// A plain copy of every table, one gzipped line per row, in backups/.
// Run it by hand or from a scheduler:
//   node --env-file=.env scripts/backup.mjs
// Restore is a small script of your own: read a line, JSON.parse it, insert it.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import pg from 'pg';

const TABLES = [
  'users',
  'sessions',
  'guilds',
  'guild_members',
  'guild_roles',
  'guild_member_roles',
  'channels',
  'messages',
  'reads',
  'invites',
  'invite_uses',
  'friendships',
  'dms',
  'dm_messages',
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
const dir = path.join(process.cwd(), 'backups');
fs.mkdirSync(dir, { recursive: true });

const client = new pg.Client({ connectionString: url, ssl: url.includes('neon.tech') ? { rejectUnauthorized: false } : undefined });
await client.connect();

let rows = 0;
for (const table of TABLES) {
  const result = await client.query(`SELECT * FROM ${table}`);
  const text = result.rows.map((row) => `${JSON.stringify(row)}\n`).join('');
  const file = path.join(dir, `${stamp}-${table}.ndjson.gz`);
  await pipeline(Readable.from([text]), zlib.createGzip({ level: 9 }), fs.createWriteStream(file));
  rows += result.rows.length;
  console.log(`${table}: ${result.rows.length} rows`);
}

await client.end();
console.log(`\nDone. ${rows} rows in ${dir}`);
