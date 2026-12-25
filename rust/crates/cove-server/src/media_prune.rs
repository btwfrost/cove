//! Daily cleanup of media rows that nothing points at, ported from Node.

use crate::now_ms;
use crate::r2;
use sqlx::PgPool;
use std::time::Duration;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const KEEP_DAYS: u64 = 7;
const BATCH: i64 = 300;

/// Removes one batch of unused media older than seven days. Returns the number
/// of rows removed. One bad row does not stop the batch.
pub async fn prune_media_once(pool: &PgPool, now: u64) -> u64 {
    let cutoff = now.saturating_sub(KEEP_DAYS * DAY_MS);
    let rows: Result<Vec<(String, Option<String>)>, sqlx::Error> = sqlx::query_as(
        "SELECT m.id, m.url FROM media m
          WHERE m.created_at < $1
            AND NOT EXISTS (
              SELECT 1 FROM messages x WHERE x.media_id = m.id OR m.id = ANY(x.media_ids)
            )
            AND NOT EXISTS (
              SELECT 1 FROM dm_messages x WHERE x.media_id = m.id OR m.id = ANY(x.media_ids)
            )
            AND NOT EXISTS (
              SELECT 1 FROM users u
               WHERE u.avatar_media_id = m.id
                  OR u.banner_media_id = m.id
                  OR u.background_media_id = m.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM guilds g
               WHERE g.icon_media_id = m.id OR g.banner_media_id = m.id
            )
            AND NOT EXISTS (SELECT 1 FROM guild_emojis e WHERE e.media_id = m.id)
            AND NOT EXISTS (SELECT 1 FROM guild_stickers s WHERE s.media_id = m.id)
            AND NOT EXISTS (SELECT 1 FROM guild_sounds s WHERE s.media_id = m.id)
          LIMIT $2",
    )
    .bind(cutoff as i64)
    .bind(BATCH)
    .fetch_all(pool)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "media prune select failed");
            return 0;
        }
    };
    let mut removed = 0u64;
    for (id, url) in rows {
        let mut tx = match pool.begin().await {
            Ok(tx) => tx,
            Err(error) => {
                tracing::warn!(%error, "media prune transaction failed");
                continue;
            }
        };
        // Delete only if nothing started pointing at the row since the select,
        // and keep the row until the object delete succeeds. If R2 fails, the
        // rollback leaves the row for the next run instead of an orphan object.
        let deleted: Result<Option<Option<String>>, sqlx::Error> = sqlx::query_scalar(
            "DELETE FROM media m
              WHERE m.id = $1 AND m.created_at < $2
                AND NOT EXISTS (
                  SELECT 1 FROM messages x WHERE x.media_id = m.id OR m.id = ANY(x.media_ids)
                )
                AND NOT EXISTS (
                  SELECT 1 FROM dm_messages x WHERE x.media_id = m.id OR m.id = ANY(x.media_ids)
                )
                AND NOT EXISTS (
                  SELECT 1 FROM users u
                   WHERE u.avatar_media_id = m.id
                      OR u.banner_media_id = m.id
                      OR u.background_media_id = m.id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM guilds g
                   WHERE g.icon_media_id = m.id OR g.banner_media_id = m.id
                )
                AND NOT EXISTS (SELECT 1 FROM guild_emojis e WHERE e.media_id = m.id)
                AND NOT EXISTS (SELECT 1 FROM guild_stickers s WHERE s.media_id = m.id)
                AND NOT EXISTS (SELECT 1 FROM guild_sounds s WHERE s.media_id = m.id)
              RETURNING m.url",
        )
        .bind(&id)
        .bind(cutoff as i64)
        .fetch_optional(&mut *tx)
        .await;
        match deleted {
            Ok(Some(deleted_url)) => {
                let object = deleted_url.or(url);
                if let Err(error) = r2::forget_media_object(object.as_deref()).await {
                    tracing::warn!(%error, media_id = %id, "media prune object delete failed");
                    let _ = tx.rollback().await;
                    continue;
                }
                match tx.commit().await {
                    Ok(()) => removed += 1,
                    Err(error) => {
                        tracing::warn!(%error, media_id = %id, "media prune commit failed");
                    }
                }
            }
            Ok(None) => {
                let _ = tx.rollback().await;
            }
            Err(error) => {
                let _ = tx.rollback().await;
                tracing::warn!(%error, "media prune delete failed");
            }
        }
    }
    removed
}

/// Runs once shortly after boot, then once a day, like the Node job.
pub fn spawn_media_prune(pool: PgPool) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            let removed = prune_media_once(&pool, now_ms()).await;
            if removed > 0 {
                tracing::info!(removed, "pruned unused media");
            }
            tokio::time::sleep(Duration::from_millis(DAY_MS)).await;
        }
    });
}
