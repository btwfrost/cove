// One gzipped file with every table and every R2 media object, one JSON line
// per row or object.
//   node --env-file=.env scripts/backup.mjs
//   BACKUP_DIR=/tmp/copies node --env-file=.env scripts/backup.mjs
// A table line looks like {"table":"users","row":{...}}. An R2 media line
// looks like {"media":{"key":"media/<id>","mime":"...","bytes":"<base64>"}}.
// To restore, read the lines, insert table rows in order, then restore media.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { getObjectBytes, r2Config } from '../server/r2.mjs';
import { TABLES } from './tables.mjs';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = path.resolve(process.env.BACKUP_DIR || path.join(process.cwd(), 'backups'));
fs.mkdirSync(dir, { recursive: true });

const name = `${stamp}-cove.ndjson.gz`;
const finalFile = path.join(dir, name);
const partFile = `${finalFile}.part`;

function write(stream, text) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      stream.off('drain', onDrain);
      reject(error);
    };
    const onDrain = () => {
      stream.off('error', onError);
      resolve();
    };
    stream.once('error', onError);
    if (stream.write(text)) {
      stream.off('error', onError);
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

const client = new pg.Client({
  connectionString: url,
  // Hosted Postgres providers need TLS. A local Postgres usually does not.
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(url)
    ? { rejectUnauthorized: true }
    : undefined,
});
await client.connect();

const gzip = zlib.createGzip({ level: 9 });
// Attach the rejection handler now, so an early stream error is not reported
// as an unhandled rejection before the write loop finishes.
const finished = pipeline(gzip, fs.createWriteStream(partFile)).then(
  () => null,
  (error) => error,
);
let total = 0;
let mediaTotal = 0;
let mediaBytes = 0;
const failures = [];

try {
  for (const table of TABLES) {
    try {
      // Rows with a self-reference need their parent first. Anyone referenced
      // by another user's suspended_by (the operator) comes before the others.
      let result;
      if (table === 'users') {
        result = await client.query(
          `SELECT u.* FROM users u
            ORDER BY CASE WHEN EXISTS (
              SELECT 1 FROM users s WHERE s.suspended_by = u.id
            ) THEN 0 ELSE 1 END, u.created_at ASC, u.id ASC`,
        );
      } else if (table === 'messages') {
        result = await client.query(
          `SELECT * FROM messages
            ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, created_at ASC, id ASC`,
        );
      } else {
        result = await client.query(`SELECT * FROM ${table}`);
      }
      const text = result.rows.map((row) => `${JSON.stringify({ table, row })}\n`).join('');
      if (text) await write(gzip, text);
      total += result.rows.length;
      console.log(`${table}: ${result.rows.length} rows`);
    } catch (error) {
      failures.push(`${table}: ${error.message}`);
      console.error(`${table}: failed, ${error.message}`);
    }
  }

  // Pictures and files in R2 live outside the database rows. Copy each
  // referenced object into the same archive, so one backup restores both.
  let mediaRows = [];
  try {
    const result = await client.query(
      'SELECT id, url, mime FROM media WHERE url IS NOT NULL ORDER BY id',
    );
    mediaRows = result.rows;
  } catch (error) {
    failures.push(`r2 media list: ${error.message}`);
    console.error(`r2 media list: failed, ${error.message}`);
  }

  if (mediaRows.length > 0) {
    const config = r2Config();
    if (!config) {
      const message = `${mediaRows.length} media row(s) point at R2, but R2_* variables are not set`;
      failures.push(`r2 media: ${message}`);
      console.error(`r2 media: failed, ${message}`);
    } else {
      console.log(`r2 media: ${mediaRows.length} object(s) from ${config.bucket}`);
      for (const row of mediaRows) {
        try {
          const bytes = await getObjectBytes(row.url);
          const entry = {
            media: {
              key: row.url,
              mime: row.mime || 'application/octet-stream',
              bytes: bytes.toString('base64'),
            },
          };
          await write(gzip, `${JSON.stringify(entry)}\n`);
          mediaTotal += 1;
          mediaBytes += bytes.length;
        } catch (error) {
          failures.push(`r2 ${row.id}: ${error.message}`);
          console.error(`r2 ${row.id}: failed, ${error.message}`);
        }
      }
      console.log(
        `r2 media: ${mediaTotal} object(s), ${(mediaBytes / 1024 / 1024).toFixed(1)} MB copied`,
      );
    }
  }

  await new Promise((resolve) => gzip.end(resolve));
  const streamError = await finished;
  if (streamError) throw streamError;

  if (failures.length > 0) {
    console.error(`\n${failures.length} item(s) failed. Left ${partFile} in place, no rename.`);
    process.exitCode = 1;
  } else {
    fs.renameSync(partFile, finalFile);
    const size = fs.statSync(finalFile).size;
    console.log(
      `\nDone. ${total} rows, ${mediaTotal} R2 object(s), ${(size / 1024 / 1024).toFixed(1)} MB in ${finalFile}`,
    );
  }
} catch (error) {
  console.error(`Backup failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
