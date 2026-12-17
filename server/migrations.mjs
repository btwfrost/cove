// Numbered database migrations. Every file in ./migrations runs once, in
// version order. A Postgres advisory lock makes several booting machines wait
// for one another, so only one applies a migration and the rest see it done.
// A checksum catches an edited file that already ran somewhere.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

const DIR = new URL('./migrations/', import.meta.url);
const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const LOCK_ID = 742130951;

/** Reads the migration files in version order. */
export function listMigrations() {
  const seen = new Set();
  const files = readdirSync(DIR)
    .filter((name) => FILE.test(name))
    .sort();
  return files.map((name) => {
    const version = name.match(FILE)[1];
    if (seen.has(version)) {
      throw new Error(`Two database migrations use version ${version}.`);
    }
    seen.add(version);
    const sql = readFileSync(new URL(name, DIR), 'utf8');
    return {
      version,
      name,
      sql,
      // Hash with LF endings so Windows and Linux checkouts agree.
      checksum: createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex'),
    };
  });
}

/**
 * Applies every migration that the database does not have yet. The caller owns
 * the client connection. Each migration runs in its own transaction and is
 * recorded in schema_migrations before the next one starts.
 */
export async function applyMigrations(client) {
  await client.query('SELECT pg_advisory_lock($1::bigint)', [LOCK_ID]);
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version    TEXT PRIMARY KEY,
         name       TEXT NOT NULL,
         checksum   TEXT,
         applied_at BIGINT NOT NULL
       )`,
    );
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');
    const existing = await client.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(existing.rows.map((row) => [row.version, row.checksum]));
    let count = 0;
    for (const migration of listMigrations()) {
      if (applied.has(migration.version)) {
        const recorded = applied.get(migration.version);
        if (recorded && recorded !== migration.checksum) {
          throw new Error(
            `Database migration ${migration.name} changed after it was applied. Add a new numbered migration instead.`,
          );
        }
        if (!recorded) {
          await client.query(
            'UPDATE schema_migrations SET checksum = $1 WHERE version = $2 AND checksum IS NULL',
            [migration.checksum, migration.version],
          );
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at)
           VALUES ($1, $2, $3, $4)`,
          [migration.version, migration.name, migration.checksum, Date.now()],
        );
        await client.query('COMMIT');
        count += 1;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Database migration ${migration.name} failed: ${error.message}`, {
          cause: error,
        });
      }
    }
    return count;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_ID]).catch(() => undefined);
  }
}
