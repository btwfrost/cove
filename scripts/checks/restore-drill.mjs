// A real restore drill.
//
// Back up DATABASE_URL, make a scratch database on RESTORE_DATABASE_URL,
// restore the file into it, compare every table's row count, then boot the app
// against the copy and ask it for /api/config. A backup that cannot restore is
// not a backup.
//
//   DATABASE_URL=... RESTORE_DATABASE_URL=... npm run check:restore
//
// The source may be remote only when COVE_RESTORE_DRILL=1, so a stray .env
// cannot quietly copy production during a normal test run.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import zlib from 'node:zlib';
import readline from 'node:readline';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { TABLES } from '../tables.mjs';

const SOURCE = String(process.env.DATABASE_URL ?? '').trim();
const TARGET = String(process.env.RESTORE_DATABASE_URL ?? '').trim();
const LOCAL = (url) => {
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname); }
  catch { return false; }
};
const scratch = `cove_restore_${crypto.randomBytes(8).toString('hex')}`;
const work = await mkdtemp(path.join(os.tmpdir(), 'cove-restore-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function note(ok, label, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

function admin(url) {
  return new pg.Client({
    connectionString: url,
    ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(url)
      ? { rejectUnauthorized: true }
      : undefined,
  });
}

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function readSafetySnapshot(client) {
  const users = await client.query(
    `SELECT id, suspended_at, suspended_until, suspension_reason, suspended_by
       FROM users
      WHERE suspended_at IS NOT NULL OR suspended_until IS NOT NULL
         OR suspension_reason IS NOT NULL OR suspended_by IS NOT NULL
      ORDER BY id`,
  );
  const audit = await client.query(
    `SELECT id, actor_id, actor_name, action, target_type, target_id, target_name,
            reason, detail, created_at
       FROM operator_audit ORDER BY id`,
  );
  const bans = await client.query(
    `SELECT guild_id, user_id, banned_by, reason, created_at
       FROM guild_bans ORDER BY guild_id, user_id`,
  );
  const timeouts = await client.query(
    `SELECT guild_id, user_id, until, moderator_id, created_at
       FROM guild_timeouts ORDER BY guild_id, user_id`,
  );
  return {
    users: users.rows,
    audit: audit.rows,
    bans: bans.rows,
    timeouts: timeouts.rows,
  };
}

async function countsInFile(file) {
  const counts = new Map(TABLES.map((table) => [table, 0]));
  const lines = readline.createInterface({
    input: createReadStream(file).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (!entry.table || !counts.has(entry.table)) continue;
    counts.set(entry.table, (counts.get(entry.table) ?? 0) + 1);
  }
  return counts;
}

if (!SOURCE || !TARGET) {
  console.error('Set DATABASE_URL (source) and RESTORE_DATABASE_URL (target server).');
  await rm(work, { recursive: true, force: true });
  process.exit(1);
}
if (!LOCAL(SOURCE) && process.env.COVE_RESTORE_DRILL !== '1') {
  console.error('DATABASE_URL is remote. Set COVE_RESTORE_DRILL=1 to allow a remote source.');
  await rm(work, { recursive: true, force: true });
  process.exit(1);
}
if (!LOCAL(TARGET)) {
  console.error('RESTORE_DATABASE_URL must be a local disposable Postgres server.');
  await rm(work, { recursive: true, force: true });
  process.exit(1);
}

let targetAdmin;
let scratchCreated = false;
let app;
try {
  const sourceDb = admin(SOURCE);
  await sourceDb.connect();
  let sourceSafety;
  try { sourceSafety = await readSafetySnapshot(sourceDb); }
  finally { await sourceDb.end().catch(() => undefined); }
  const safetyRows =
    sourceSafety.users.length +
    sourceSafety.audit.length +
    sourceSafety.bans.length +
    sourceSafety.timeouts.length;
  if (safetyRows === 0 && process.env.COVE_RESTORE_ALLOW_EMPTY_SAFETY !== '1') {
    throw new Error(
      'the source has no safety records; seed a suspended account, audit entry, ban and timeout first',
    );
  }
  note(true, 'the source safety records were read', `${sourceSafety.users.length} suspended account(s)`);

  const backup = await run(process.execPath, ['scripts/backup.mjs'], {
    DATABASE_URL: SOURCE,
    BACKUP_DIR: work,
  });
  note(backup.code === 0, 'the backup command finished');
  if (backup.code !== 0) throw new Error('the backup command failed');

  const file = (await readdir(work)).find((name) => name.endsWith('.ndjson.gz'));
  note(Boolean(file), 'a backup file was written');
  if (!file) throw new Error('no backup file');
  const filePath = path.join(work, file);
  const expected = await countsInFile(filePath);
  note(true, 'the backup file reads as JSON', `${[...expected.values()].reduce((a, b) => a + b, 0)} rows`);

  targetAdmin = admin(TARGET);
  await targetAdmin.connect();
  await targetAdmin.query(`CREATE DATABASE "${scratch}"`);
  scratchCreated = true;
  note(true, 'a scratch database was made', scratch);

  const restore = await run(process.execPath, ['scripts/restore.mjs', filePath], {
    RESTORE_DATABASE_URL: withDatabase(TARGET, scratch),
    RESTORE_FORCE: '',
    // Keep the drill away from the production bucket. Media in the archive is
    // restored into the scratch database instead.
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET: '',
    R2_ENDPOINT: '',
  });
  note(restore.code === 0, 'the file restores into the empty database');
  if (restore.code !== 0) throw new Error('the restore command failed');

  const copy = admin(withDatabase(TARGET, scratch));
  await copy.connect();
  let mismatches = 0;
  for (const table of TABLES) {
    const row = await copy.query(`SELECT count(*)::int AS n FROM "${table}"`);
    const actual = Number(row.rows[0]?.n ?? 0);
    const wanted = expected.get(table) ?? 0;
    if (actual !== wanted) {
      mismatches += 1;
      console.log(`     ${table}: wanted ${wanted}, found ${actual}`);
    }
  }
  note(mismatches === 0, 'every table has the same row count as the backup');
  const copySafety = await readSafetySnapshot(copy);
  note(
    JSON.stringify(copySafety) === JSON.stringify(sourceSafety),
    'the restored safety records match the source',
    `users=${copySafety.users.length} audit=${copySafety.audit.length} bans=${copySafety.bans.length} timeouts=${copySafety.timeouts.length}`,
  );
  const dangling = await copy.query(
    `SELECT count(*)::int AS n FROM users u
       LEFT JOIN users op ON op.id = u.suspended_by
      WHERE u.suspended_by IS NOT NULL AND op.id IS NULL`,
  );
  note(
    Number(dangling.rows[0]?.n ?? 0) === 0,
    'no restored suspension points at a missing operator',
  );
  // Make a temporary operator only in the restored copy. Never change the
  // source or reuse a real operator's credentials. Prefer a restored suspended
  // account; if none exists, add one only after comparing the restored data.
  const testOperator = `drill_${crypto.randomBytes(6).toString('hex')}`;
  const testPassword = crypto.randomBytes(24).toString('base64url');
  const operatorId = crypto.randomUUID();
  await copy.query(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, $2, 'Restore drill operator', $3, '#3ee0bb', '1000', 'offline', $4)`,
    [operatorId, testOperator, bcrypt.hashSync(testPassword, 10), Date.now()],
  );
  let targetId = copySafety.users.find((user) =>
    user.suspended_at != null && (user.suspended_until == null || Number(user.suspended_until) > Date.now()),
  )?.id;
  if (!targetId) {
    targetId = crypto.randomUUID();
    await copy.query(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at, suspended_at, suspended_by)
       VALUES ($1, $2, 'Restore drill target', 'x', '#3ee0bb', '1001', 'offline', $3, $3, $4)`,
      [targetId, `drill_${crypto.randomBytes(6).toString('hex')}`, Date.now(), operatorId],
    );
    console.log('note no restored suspended account; using a scratch-only target');
  }
  await copy.end();

  const port = await freePort();
  const env = {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? '',
    TMP: process.env.TMP ?? '',
    DATABASE_URL: withDatabase(TARGET, scratch),
    OPERATOR_USERNAME: testOperator,
    COVE_PORT: String(port),
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    ALLOW_SIGNUP: 'false',
    MAILJET_API_KEY: '',
    MAILJET_SECRET_KEY: '',
    TURNSTILE_SITE_KEY: '',
    TURNSTILE_SECRET_KEY: '',
    COVE_EMAIL_DEBUG: '1',
    SITE_ORIGIN: `http://127.0.0.1:${port}`,
    // The drilled app must never touch the production media bucket, including
    // the media prune tick that runs after boot.
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET: '',
    R2_ENDPOINT: '',
  };
  app = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    // Do not inherit production mail, push, bus, helper or storage secrets.
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  app.stdout.on('data', (chunk) => {
    log += chunk;
  });
  app.stderr.on('data', (chunk) => {
    log += chunk;
  });
  let up = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/config`);
      if (response.ok) {
        up = true;
        break;
      }
    } catch {
      /* still booting */
    }
    await wait(1000);
  }
  note(up, 'the app starts against the restored copy');
  if (!up) {
    console.log(log.slice(0, 2000));
    throw new Error('the restored app did not start');
  }
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: testOperator, password: testPassword }),
    signal: AbortSignal.timeout(10_000),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((item) => item.split(';')[0]).join('; ');
  if (login.status !== 200 || !cookie) throw new Error('scratch operator could not sign in');
  note(true, 'the scratch operator signs in');
  const clear = await fetch(`${base}/api/admin/users/${targetId}/unsuspend`, {
    method: 'POST', headers: { cookie }, signal: AbortSignal.timeout(10_000),
  });
  if (clear.status !== 200) throw new Error(`scratch unsuspend returned ${clear.status}`);
  const audit = await fetch(`${base}/api/admin/audit`, {
    headers: { cookie }, signal: AbortSignal.timeout(10_000),
  });
  if (!audit.ok) throw new Error(`scratch audit returned ${audit.status}`);
  const auditBody = await audit.json();
  const entries = (auditBody.entries ?? []).filter(
    (entry) => entry.targetId === targetId && entry.action === 'unsuspend_user' && entry.actorName === testOperator,
  );
  if (entries.length !== 1) throw new Error('scratch unsuspend audit entry is missing or duplicated');
  const verify = admin(withDatabase(TARGET, scratch));
  await verify.connect();
  try {
    const row = await verify.query('SELECT suspended_at, suspended_by FROM users WHERE id = $1', [targetId]);
    if (!row.rows[0] || row.rows[0].suspended_at !== null || row.rows[0].suspended_by !== null) {
      throw new Error('scratch account remains suspended');
    }
  } finally { await verify.end(); }
  note(true, 'the scratch operator clears a suspension and sees its audit entry');
} catch (error) {
  let message = String(error?.message ?? 'unknown error');
  for (const value of [SOURCE, TARGET, process.env.R2_SECRET_ACCESS_KEY, process.env.R2_ACCESS_KEY_ID]) {
    if (value) message = message.split(value).join('[redacted]');
  }
  console.error('drill error:', message);
  process.exitCode = 1;
} finally {
  if (app) {
    app.kill('SIGTERM');
    await wait(500);
    app.kill('SIGKILL');
  }
  if (targetAdmin) {
    if (scratchCreated) {
      await targetAdmin
        .query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`)
        .catch(() => { console.error('could not drop scratch database'); process.exitCode = 1; });
    }
    await targetAdmin.end().catch(() => undefined);
  }
  await rm(work, { recursive: true, force: true });
}

console.log(process.exitCode ? 'restore drill failed' : 'restore drill passed');
