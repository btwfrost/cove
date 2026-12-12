// One gzipped file with every table, one JSON line per row.
//   node --env-file=.env scripts/backup.mjs
//   BACKUP_DIR=/tmp/copies node --env-file=.env scripts/backup.mjs
// A line looks like {"table":"users","row":{...}}. To restore, read the lines
// and insert them in table order.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';

const TABLES = [
  'users',
  'sessions',
  'guilds',
  'guild_members',
  'guild_timeouts',
  'guild_bans',
  'guild_audit',
  'guild_roles',
  'guild_member_roles',
  'channel_categories',
  'channels',
  'channel_overrides',
  'messages',
  'message_pins',
  'reads',
  'invites',
  'invite_uses',
  'friendships',
  'blocks',
  'dms',
  'dm_messages',
  'dm_reads',
  'bots',
  'push_subscriptions',
  'media',
  'reports',
  'contact_messages',
];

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
    stream.once('error', reject);
    if (stream.write(text)) resolve();
    else stream.once('drain', resolve);
  });
}

const client = new pg.Client({
  connectionString: url,
  ssl: url.includes('neon.tech') ? { rejectUnauthorized: false } : undefined,
});
await client.connect();

const gzip = zlib.createGzip({ level: 9 });
const finished = pipeline(gzip, fs.createWriteStream(partFile));
let total = 0;
const failures = [];

try {
  for (const table of TABLES) {
    try {
      const result = await client.query(`SELECT * FROM ${table}`);
      const text = result.rows.map((row) => `${JSON.stringify({ table, row })}\n`).join('');
      if (text) await write(gzip, text);
      total += result.rows.length;
      console.log(`${table}: ${result.rows.length} rows`);
    } catch (error) {
      failures.push(`${table}: ${error.message}`);
      console.error(`${table}: failed, ${error.message}`);
    }
  }

  await new Promise((resolve) => gzip.end(resolve));
  await finished;

  if (failures.length > 0) {
    console.error(`\n${failures.length} table(s) failed. Left ${partFile} in place, no rename.`);
    process.exitCode = 1;
  } else {
    fs.renameSync(partFile, finalFile);
    const size = fs.statSync(finalFile).size;
    console.log(`\nDone. ${total} rows, ${(size / 1024 / 1024).toFixed(1)} MB in ${finalFile}`);
  }
} catch (error) {
  console.error(`Backup failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
