//! Shared PostgreSQL migrations for the Rust rewrite.
//!
//! The migration files live in `server/migrations` and are embedded at build
//! time. The Rust runner writes the same `schema_migrations` rows and SHA-256
//! checksums as `server/migrations.mjs`, and takes the same advisory lock id,
//! so Node and Rust can share one database during the migration without a
//! schema fork.

use sha2::{Digest, Sha256};
use sqlx::{Connection, PgPool, Postgres, Transaction};
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

/// One numbered SQL migration.
pub struct Migration {
    pub version: &'static str,
    pub name: &'static str,
    pub sql: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

const LOCK_ID: i64 = 742130951;

/// Number of shared migration files embedded in this build.
pub fn migration_count() -> usize {
    MIGRATIONS.len()
}

fn checksum(sql: &str) -> String {
    let normal = sql.replace("\r\n", "\n");
    hex::encode(Sha256::digest(normal.as_bytes()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Applies every migration the database does not have yet. Returns the count
/// of newly applied files.
///
/// The advisory lock is transaction-scoped and all pending migrations commit
/// as one unit. PostgreSQL releases the lock on commit, rollback or a dropped
/// connection, so a failed boot cannot leave lock 742130951 held in the pool.
/// It still conflicts with the Node runner's session-level lock of the same
/// id, so only one service applies a migration at a time.
pub async fn migrate(pool: &PgPool) -> Result<u32, sqlx::Error> {
    let mut conn = pool.acquire().await?;
    let mut tx = conn.begin().await?;
    match migrate_locked(&mut tx).await {
        Ok(count) => {
            tx.commit().await?;
            Ok(count)
        }
        Err(error) => {
            tx.rollback().await.ok();
            Err(error)
        }
    }
}

async fn migrate_locked(tx: &mut Transaction<'_, Postgres>) -> Result<u32, sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(LOCK_ID)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
           version    TEXT PRIMARY KEY,
           name       TEXT NOT NULL,
           checksum   TEXT,
           applied_at BIGINT NOT NULL
         )",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT")
        .execute(&mut **tx)
        .await?;

    let rows: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT version, checksum FROM schema_migrations")
            .fetch_all(&mut **tx)
            .await?;
    let applied: HashMap<String, Option<String>> = rows.into_iter().collect();
    let mut count = 0_u32;

    for migration in MIGRATIONS {
        let sum = checksum(migration.sql);
        if let Some(recorded) = applied.get(migration.version) {
            match recorded {
                Some(recorded) if recorded != &sum => {
                    return Err(sqlx::Error::Protocol(format!(
                        "Database migration {} changed after it was applied. Add a new numbered migration instead.",
                        migration.name
                    )));
                }
                Some(_) => {}
                None => {
                    sqlx::query(
                        "UPDATE schema_migrations SET checksum = $1 WHERE version = $2 AND checksum IS NULL",
                    )
                    .bind(&sum)
                    .bind(migration.version)
                    .execute(&mut **tx)
                    .await?;
                }
            }
            continue;
        }

        let result = async {
            sqlx::raw_sql(migration.sql).execute(&mut **tx).await?;
            sqlx::query(
                "INSERT INTO schema_migrations (version, name, checksum, applied_at)
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(migration.version)
            .bind(migration.name)
            .bind(&sum)
            .bind(now_ms())
            .execute(&mut **tx)
            .await?;
            Ok::<(), sqlx::Error>(())
        }
        .await;
        if let Err(error) = result {
            return Err(sqlx::Error::Protocol(format!(
                "Database migration {} failed: {error}",
                migration.name
            )));
        }
        count += 1;
    }
    Ok(count)
}
