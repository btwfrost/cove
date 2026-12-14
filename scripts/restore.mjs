// Restore one backup file into an EMPTY database.
//
//   RESTORE_DATABASE_URL=postgres://... node scripts/restore.mjs backups/<file>.ndjson.gz
//
// The target comes from RESTORE_DATABASE_URL, never DATABASE_URL, so a typo in
// a shell cannot overwrite the live database. The script refuses a target that
// already holds accounts. The file is written table by table in backup order,
// which is also foreign-key order; rows that already exist are skipped.
import fs from 'node:fs';
import zlib from 'node:zlib';
import readline from 'node:readline';
import pg from 'pg';
import { TABLES } from './tables.mjs';

const file = process.argv[2];
const target = String(process.env.RESTORE_DATABASE_URL ?? '').trim();
if (!file || !target) {
  console.error('usage: RESTORE_DATABASE_URL=postgres://... node scripts/restore.mjs <backup.ndjson.gz>');
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error(`No such backup file: ${file}`);
  process.exit(1);
}

// server/db.mjs reads DATABASE_URL the moment it loads. Point it at the target
// so its schema helper uses the restored database, never the source.
process.env.DATABASE_URL = target;
const { SCHEMA_SQL, closeDb } = await import('../server/db.mjs');

const client = new pg.Client({
  connectionString: target,
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(target)
    ? { rejectUnauthorized: true }
    : undefined,
});
await client.connect();

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;
const started = Date.now();

try {
  await client.query(SCHEMA_SQL);
  const existing = await client.query('SELECT count(*)::int AS n FROM users');
  if (Number(existing.rows[0]?.n ?? 0) > 0 && process.env.RESTORE_FORCE !== '1') {
    throw new Error('The target database already has accounts. Use an empty database.');
  }

  let currentTable = null;
  let batch = [];
  const counts = new Map(TABLES.map((table) => [table, 0]));

  async function flush() {
    if (batch.length === 0) return;
    const columns = Object.keys(batch[0]);
    const rows = columns.map((column) => quote(column)).join(', ');
    // One statement per batch, not one per row. A production backup has
    // hundreds of thousands of rows; a round trip for each would take hours.
    const values = batch
      .map(
        (row, rowIndex) =>
          `(${columns
            .map((_, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`)
            .join(', ')})`,
      )
      .join(', ');
    const sql = `INSERT INTO ${quote(currentTable)} (${rows}) VALUES ${values} ON CONFLICT DO NOTHING`;
    const result = await client.query(
      sql,
      batch.flatMap((row) => columns.map((column) => row[column])),
    );
    counts.set(currentTable, (counts.get(currentTable) ?? 0) + (result.rowCount ?? 0));
    batch = [];
  }

  await client.query('BEGIN');
  const lines = readline.createInterface({
    input: fs.createReadStream(file).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error(`A backup line is not JSON near table ${currentTable ?? 'unknown'}.`);
    }
    const table = String(entry.table ?? '');
    if (!TABLES.includes(table)) throw new Error(`Unknown table in the backup: ${table}`);
    // Pictures and files can be megabytes each. Keep their batches small so a
    // production restore does not build a multi-gigabyte query in memory.
    const batchLimit = table === 'media' ? 5 : 200;
    if (table !== currentTable || batch.length >= batchLimit) {
      await flush();
      currentTable = table;
    }
    batch.push(entry.row);
  }
  await flush();
  await client.query('COMMIT');

  console.log(`Restored ${file} into ${target.replace(/:[^:@/]+@/, ':***@')}`);
  for (const table of TABLES) console.log(`${table}: ${counts.get(table)} rows restored`);
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  console.error(`Restore failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
  await closeDb().catch(() => undefined);
}
