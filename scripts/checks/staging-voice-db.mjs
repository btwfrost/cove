// Staging database helpers: stale test data cleanup, counts and identity guard.
import { parseJsonLine } from './staging-voice-shared.mjs';
import { sshNode } from './staging-voice-fly.mjs';
import { PRODUCTION_APP, STAGING_APP } from './staging-voice-constants.mjs';

const CLEAN_SCRIPT = `import { pool, closeDb } from '/app/server/db.mjs';
const before = await pool.query("SELECT (SELECT count(*)::int FROM users WHERE username LIKE 'staging_voice_%') AS users, (SELECT count(*)::int FROM guilds WHERE name ILIKE 'staging voice%') AS guilds");
const client = await pool.connect();
try {
  await client.query('BEGIN');
  const guilds = await client.query("DELETE FROM guilds WHERE name ILIKE 'staging voice%'");
  const users = await client.query("DELETE FROM users WHERE username LIKE 'staging_voice_%'");
  await client.query('COMMIT');
  const after = await pool.query("SELECT (SELECT count(*)::int FROM users WHERE username LIKE 'staging_voice_%') AS users, (SELECT count(*)::int FROM guilds WHERE name ILIKE 'staging voice%') AS guilds");
  console.log(JSON.stringify({ before: before.rows[0], deleted: { guilds: guilds.rowCount, users: users.rowCount }, after: after.rows[0] }));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await closeDb();
}`;
const COUNT_SCRIPT = `import { pool, closeDb } from '/app/server/db.mjs';
const result = await pool.query("SELECT (SELECT count(*)::int FROM users WHERE username LIKE 'staging_voice_%') AS users, (SELECT count(*)::int FROM guilds WHERE name ILIKE 'staging voice%') AS guilds");
console.log(JSON.stringify(result.rows[0]));
await closeDb();`;
const DB_IDENTITY_SCRIPT = `import crypto from 'node:crypto';
import { directNeonUrl } from '/app/server/dbUrl.mjs';
const raw = directNeonUrl(String(process.env.DATABASE_URL ?? '').trim(), false);
if (!raw) { console.error('DATABASE_URL is missing'); process.exit(1); }
const url = new URL(raw);
const identity = url.hostname + ':' + (url.port || '5432') + '/' + url.pathname.replace(/^\\//, '');
console.log(crypto.createHash('sha256').update(identity).digest('hex'));`;

export function cleanStaleData(options, app = STAGING_APP) {
  const result = sshNode(options, app, CLEAN_SCRIPT, 'cove-staging-clean.mjs');
  if (result.status !== 0) throw new Error('Cannot clean stale staging test data over Fly SSH.');
  const data = parseJsonLine(result.stdout, 'Cannot read the stale staging cleanup result.');
  if ((data.after?.users ?? 0) > 0 || (data.after?.guilds ?? 0) > 0) {
    throw new Error('Stale staging test data was not fully removed.');
  }
  return data;
}

export function countStaleData(options, app = STAGING_APP) {
  const result = sshNode(options, app, COUNT_SCRIPT, 'cove-staging-count.mjs');
  if (result.status !== 0) throw new Error('Cannot verify staging test data removal over Fly SSH.');
  return parseJsonLine(result.stdout, 'Cannot read the staging test data count.');
}

export function databaseIdentity(options, app) {
  const result = sshNode(options, app, DB_IDENTITY_SCRIPT, 'cove-staging-db-id.mjs');
  const label = app === STAGING_APP ? 'staging' : 'production';
  if (result.status !== 0) throw new Error(`Cannot read the ${label} database identity over Fly SSH.`);
  const hash = String(result.stdout).trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Cannot read the ${label} database identity over Fly SSH.`);
  }
  return hash;
}

export function assertSeparateDatabase(options) {
  const staging = databaseIdentity(options, STAGING_APP);
  let production;
  try {
    production = databaseIdentity(options, PRODUCTION_APP);
  } catch {
    throw new Error('Cannot verify that staging uses a separate database from production.');
  }
  if (staging === production) {
    throw new Error('Staging database matches production database; refusing to run.');
  }
}
