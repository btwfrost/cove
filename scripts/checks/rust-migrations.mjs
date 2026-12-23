// Proves a database migrated by the Rust `cove-db` crate is accepted by the
// Node migration runner: every version is present, checksums match Node's
// SHA-256 of the same file, and Node applies nothing new.
import pg from 'pg';
import { applyMigrations, listMigrations } from '../../server/migrations.mjs';

const source = String(process.env.DATABASE_URL ?? '').trim();
if (!source) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(source);
if (!local && process.env.COVE_MIGRATION_TEST !== '1') {
  console.error('Use a disposable local Postgres, or set COVE_MIGRATION_TEST=1 for a disposable test database.');
  process.exit(1);
}

const client = new pg.Client({ connectionString: source, ssl: local ? false : { rejectUnauthorized: true } });
await client.connect();
try {
  const migrations = listMigrations();
  const rows = (
    await client.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
  ).rows;
  const missing = migrations.filter((migration) => !rows.some((row) => row.version === migration.version));
  if (missing.length) {
    console.error(
      `The database is missing ${missing.length} Rust-applied migration(s): ${missing.map((m) => m.name).join(', ')}. Run cargo test first.`,
    );
    process.exitCode = 1;
  }
  const changed = migrations.filter((migration) => {
    const row = rows.find((candidate) => candidate.version === migration.version);
    return row && row.checksum !== migration.checksum;
  });
  if (changed.length) {
    console.error(`Checksums differ from Node for: ${changed.map((m) => m.name).join(', ')}`);
    process.exitCode = 1;
  }
  if (missing.length || changed.length) {
    await client.end();
    process.exit(1);
  }
  const applied = await applyMigrations(client);
  if (applied !== 0) {
    console.error(`Node re-applied ${applied} migration(s) that Rust already recorded.`);
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    console.log(
      `Rust-migrated database matches Node migrations (${migrations.length} versions, checksums equal, 0 new).`,
    );
  }
} catch (error) {
  console.error(`Rust migration parity check failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
