// Restore one backup file into an EMPTY database.
//
//   RESTORE_DATABASE_URL=postgres://... node scripts/restore.mjs backups/<file>.ndjson.gz
//
// The target comes from RESTORE_DATABASE_URL, never DATABASE_URL, so a typo in
// a shell cannot overwrite the live database. The script refuses a target that
// already holds accounts. Table rows are restored in backup order, which is
// also foreign-key order; rows that already exist are skipped.
//
// R2 media objects in the archive go back to the configured R2 bucket. If the
// restore process has no R2 variables, the bytes are put back in Postgres so
// the restored copy still shows every picture and file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import pg from 'pg';
import { putObject, r2Config } from '../server/r2.mjs';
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
// so its migration helper uses the restored database, never the source.
process.env.DATABASE_URL = target;
const { initDb, closeDb } = await import('../server/db.mjs');

const client = new pg.Client({
  connectionString: target,
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(target)
    ? { rejectUnauthorized: true }
    : undefined,
});
await client.connect();

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;
const started = Date.now();
let mediaDir = null;
const mediaEntries = [];

async function targetHasData() {
  const tables = await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name <> 'schema_migrations'
      ORDER BY table_name`,
  );
  for (const { table_name: table } of tables.rows) {
    const found = await client.query(`SELECT EXISTS (SELECT 1 FROM ${quote(table)} LIMIT 1) AS has`);
    if (found.rows[0]?.has) return table;
  }
  return null;
}

try {
  // Check the target before migrations run. A stray live URL must not even get
  // a schema migration or a baseline backfill before the restore refuses it.
  if (process.env.RESTORE_FORCE !== '1') {
    const occupied = await targetHasData();
    if (occupied) {
      throw new Error(
        `The target database already has data in ${occupied}. Use an empty database.`,
      );
    }
  }
  await initDb();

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
    if (entry.media) {
      await flush();
      currentTable = null;
      const object = entry.media;
      const key = typeof object.key === 'string' ? object.key : '';
      const encoded = typeof object.bytes === 'string' ? object.bytes : '';
      if (!key || !encoded || key.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new Error('A media entry in the backup is not valid.');
      }
      if (!mediaDir) mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-restore-media-'));
      const bytes = Buffer.from(encoded, 'base64');
      const saved = path.join(mediaDir, `object-${mediaEntries.length}.bin`);
      fs.writeFileSync(saved, bytes);
      mediaEntries.push({
        key,
        mime: typeof object.mime === 'string' && object.mime ? object.mime.slice(0, 200) : 'application/octet-stream',
        file: saved,
        size: bytes.length,
      });
      continue;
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

  let uploaded = 0;
  let putInPostgres = 0;
  if (mediaEntries.length > 0) {
    const config = r2Config();
    if (config) {
      for (const item of mediaEntries) {
        const bytes = fs.readFileSync(item.file);
        await putObject(item.key, bytes, { contentType: item.mime, timeoutMs: 120000 });
        uploaded += 1;
      }
    } else {
      for (const item of mediaEntries) {
        const bytes = fs.readFileSync(item.file);
        const result = await client.query(
          'UPDATE media SET bytes = $1, url = NULL WHERE url = $2',
          [bytes, item.key],
        );
        putInPostgres += result.rowCount ?? 0;
      }
    }
  }

  let missingObjects = 0;
  const keys = mediaEntries.map((entry) => entry.key);
  const missing = keys.length
    ? await client.query(
        'SELECT count(*)::int AS n FROM media WHERE url IS NOT NULL AND NOT (url = ANY($1::text[]))',
        [keys],
      )
    : await client.query('SELECT count(*)::int AS n FROM media WHERE url IS NOT NULL');
  missingObjects = Number(missing.rows[0]?.n ?? 0);

  console.log(`Restored ${file} into ${target.replace(/:[^:@/]+@/, ':***@')}`);
  for (const table of TABLES) console.log(`${table}: ${counts.get(table)} rows restored`);
  if (mediaEntries.length > 0) {
    const bytes = mediaEntries.reduce((sum, item) => sum + item.size, 0);
    console.log(
      `R2 media: ${mediaEntries.length} object(s), ${(bytes / 1024 / 1024).toFixed(1)} MB restored` +
        (uploaded > 0
          ? ` to bucket ${r2Config()?.bucket}`
          : putInPostgres > 0
            ? ' into Postgres bytes'
            : ''),
    );
  }
  if (missingObjects > 0) {
    console.warn(
      `Warning: ${missingObjects} media row(s) point at R2 without object bytes in this backup. Copy those bucket objects separately.`,
    );
  }
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  console.error(`Restore failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (mediaDir) fs.rmSync(mediaDir, { recursive: true, force: true });
  await client.end().catch(() => undefined);
  await closeDb().catch(() => undefined);
}
