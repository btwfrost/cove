// Live Rust vendor check: starts the built Rust server against a throwaway
// PostgreSQL database with the repository Brevo and R2 secrets, then checks:
//   1. Rust sign-up sends a real verification email through Brevo.
//   2. Rust mail health records the send and /api/status reports email ok.
//   3. Rust uploads a small file to the real R2 bucket.
//   4. Rust serves the full file and a byte range from R2.
//   5. Rust account deletion removes the R2 object.
//
// No production Fly app or database is used, and keys/object bytes are not
// printed. Required environment:
//   DATABASE_URL, BREVO_API_KEY, BREVO_TEST_TO, R2_ACCOUNT_ID,
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
// Optional: MAIL_FROM, MAIL_FROM_NAME, R2_ENDPOINT.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { deleteObject, getObjectBytes } from '../../server/r2.mjs';
import { freePort } from './free-port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PASSWORD = 'Cove-Rust-Vendor-2026!x9';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;

function note(message) {
  checks += 1;
  console.log(`ok ${checks} - ${message}`);
}

function requireEnv(name) {
  const value = String(process.env[name] ?? '').trim();
  if (!value) {
    console.error(`${name} is not set.`);
    process.exit(2);
  }
  return value;
}

async function until(fn, timeout = 30000, step = 250) {
  const end = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch (error) {
      lastError = error;
    }
    await sleep(step);
  }
  if (lastError) throw lastError;
  return false;
}

async function createThrowawayDatabase() {
  const databaseUrl = requireEnv('DATABASE_URL');
  const dbName = `cove_rust_vendor_${process.pid}_${Date.now().toString(36)}`;
  const testUrl = new URL(databaseUrl);
  testUrl.pathname = `/${dbName}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);
  return { admin, dbName, testUrl: testUrl.toString() };
}

async function startRustServer(testUrl, envOverrides) {
  const name = process.platform === 'win32' ? 'cove-server.exe' : 'cove-server';
  const binary = path.join(ROOT, 'rust', 'target', 'debug', name);
  if (!fs.existsSync(binary)) {
    throw new Error(`Rust server binary not found: ${binary}. Build cove-server first.`);
  }
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let log = '';
  const child = spawn(binary, [], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...envOverrides,
      DATABASE_URL: testUrl,
      HOST: '127.0.0.1',
      COVE_PORT: String(port),
      PORT: String(port),
      SITE_ORIGIN: base,
      NODE_ENV: 'test',
      ALLOW_SIGNUP: 'true',
      COVE_RATE_LIMIT: 'off',
      COVE_EMAIL_DEBUG: '',
      TURNSTILE_SECRET_KEY: '',
      TURNSTILE_SITE_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    log += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    log += String(chunk);
  });
  const ready = await until(async () => {
    if (child.exitCode !== null) return false;
    const response = await fetch(`${base}/api/config`);
    return response.ok;
  }, 30000, 150);
  if (!ready) {
    child.kill();
    throw new Error(`the Rust server did not start:\n${log.slice(-3000)}`);
  }
  return { child, base };
}

async function stopServer(server) {
  if (!server?.child || server.child.exitCode !== null) return;
  const exited = new Promise((resolve) => server.child.once('exit', resolve));
  server.child.kill('SIGTERM');
  await Promise.race([exited, sleep(2000)]);
  if (server.child.exitCode === null) server.child.kill('SIGKILL');
}

function sessionCookie(response) {
  const list =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') || ''];
  for (const raw of list) {
    const pair = String(raw || '').split(';')[0].trim();
    if (pair.startsWith('cove_session=')) return pair;
  }
  return '';
}

async function jsonRequest(base, route, { method = 'GET', body, cookie } = {}) {
  const headers = {
    accept: 'application/json',
    origin: base,
    referer: `${base}/app`,
  };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const brevoKey = requireEnv('BREVO_API_KEY');
const testTo = requireEnv('BREVO_TEST_TO');
const mailFrom = String(process.env.MAIL_FROM || 'no-reply@covevoice.com').trim();
const mailFromName = String(process.env.MAIL_FROM_NAME || 'Cove').trim();
const r2Env = {
  R2_ACCOUNT_ID: requireEnv('R2_ACCOUNT_ID'),
  R2_ACCESS_KEY_ID: requireEnv('R2_ACCESS_KEY_ID'),
  R2_SECRET_ACCESS_KEY: requireEnv('R2_SECRET_ACCESS_KEY'),
  R2_BUCKET: requireEnv('R2_BUCKET'),
  R2_ENDPOINT: String(process.env.R2_ENDPOINT ?? '').trim(),
};
Object.assign(process.env, r2Env);
const suffix = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
const username = `rv${suffix}`.slice(0, 20);
const displayName = 'Rust Vendor Check';
const payload = Buffer.from(`Cove Rust R2 live check ${new Date().toISOString()} ${suffix}\n`, 'utf8');

let database;
let server;
let db;
let cookie = '';
let mediaKey = '';
let accountDeleted = false;

try {
  database = await createThrowawayDatabase();
  db = new pg.Client({ connectionString: database.testUrl });
  await db.connect();
  server = await startRustServer(database.testUrl, {
    BREVO_API_KEY: brevoKey,
    MAIL_FROM: mailFrom,
    MAIL_FROM_NAME: mailFromName,
    BREVO_API_BASE: '',
    BREVO_API_URL: '',
    ...r2Env,
  });
  note('Rust server started with throwaway database');

  // 1. Rust sign-up -> send_email_code -> send_mail -> Brevo API.
  const register = await jsonRequest(server.base, '/api/auth/register', {
    method: 'POST',
    body: {
      username,
      displayName,
      email: testTo,
      password: PASSWORD,
    },
  });
  const registerText = await register.text();
  let registerBody = null;
  try {
    registerBody = registerText ? JSON.parse(registerText) : null;
  } catch {
    registerBody = null;
  }
  assert.equal(
    register.status,
    201,
    `Rust Brevo sign-up failed: HTTP ${register.status} ${registerText.slice(0, 300)}`,
  );
  assert.equal(registerBody?.verify, true, 'Rust sign-up did not ask for email verification');
  assert.equal(registerBody?.debugCode, undefined, 'Rust returned a debug code while Brevo was configured');
  note('Rust Brevo verification email accepted (HTTP 201)');

  // 2. Rust recorded the Brevo send in mail_health and reports email healthy.
  const health = await db.query('SELECT last_ok, last_error FROM mail_health WHERE id = 1');
  assert.equal(health.rows[0]?.last_ok, true, 'Rust mail_health did not record a successful send');
  assert.equal(health.rows[0]?.last_error, null, 'Rust mail_health recorded an error after success');
  note('Rust mail health recorded the Brevo send as successful');

  const statusResponse = await fetch(`${server.base}/api/status`);
  assert.ok(statusResponse.ok, `Rust /api/status failed: HTTP ${statusResponse.status}`);
  const statusBody = await statusResponse.json();
  assert.equal(statusBody?.email?.state, 'ok', `Rust status email state was ${statusBody?.email?.state}`);
  assert.equal(statusBody?.email?.lastSend?.ok, true, 'Rust status did not show the last send ok');
  assert.equal(statusBody?.ok, true, 'Rust status was not ok with mail and database healthy');
  note('Rust status reports email ok with live sender readiness');

  // Verify the throwaway account in its database so it can sign in for R2.
  const verified = await db.query('UPDATE users SET email_verified = TRUE WHERE username = $1', [
    username,
  ]);
  assert.equal(verified.rowCount, 1, 'throwaway user was not found for verification');

  const login = await jsonRequest(server.base, '/api/auth/login', {
    method: 'POST',
    body: { username, password: PASSWORD },
  });
  const loginBody = await login.json().catch(() => ({}));
  assert.equal(login.status, 200, `Rust login failed: HTTP ${login.status} ${JSON.stringify(loginBody)}`);
  cookie = sessionCookie(login);
  assert.ok(cookie, 'Rust login did not set a session cookie');
  note('throwaway Rust account verified and signed in');

  // 3. Rust upload -> R2 put_object_with -> media row with url and no bytes.
  const upload = await fetch(`${server.base}/api/media?kind=file&name=rust-vendor-live.txt`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      origin: server.base,
      referer: `${server.base}/app`,
      cookie,
      'content-type': 'application/octet-stream',
    },
    body: payload,
  });
  const uploadText = await upload.text();
  let uploadBody = null;
  try {
    uploadBody = uploadText ? JSON.parse(uploadText) : null;
  } catch {
    uploadBody = null;
  }
  assert.equal(
    upload.status,
    201,
    `Rust R2 upload failed: HTTP ${upload.status} ${uploadText.slice(0, 300)}`,
  );
  const mediaId = uploadBody?.media?.id;
  assert.ok(mediaId, 'Rust upload did not return a media id');
  const row = await db.query('SELECT url, bytes IS NULL AS r2 FROM media WHERE id = $1', [mediaId]);
  assert.equal(row.rowCount, 1, 'Rust media row was not saved');
  mediaKey = String(row.rows[0]?.url || '');
  assert.match(mediaKey, /^media\/[0-9a-f-]+$/, 'Rust media row has no R2 object key');
  assert.equal(row.rows[0]?.r2, true, 'Rust stored the upload in PostgreSQL instead of R2');
  note('Rust uploaded the file to R2 (media bytes are null in PostgreSQL)');

  // 4. Rust media read -> get_object_from_env -> full and range responses.
  const full = await fetch(`${server.base}/api/media/${mediaId}`, { headers: { cookie } });
  assert.equal(full.status, 200, `Rust R2 full read failed: HTTP ${full.status}`);
  assert.equal(full.headers.get('content-type'), 'application/octet-stream');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const fullBytes = Buffer.from(await full.arrayBuffer());
  assert.equal(Buffer.compare(fullBytes, payload), 0, 'Rust R2 full read bytes did not match');
  note('Rust served the full R2 object with matching bytes');

  const range = await fetch(`${server.base}/api/media/${mediaId}`, {
    headers: { cookie, range: 'bytes=0-3' },
  });
  assert.equal(range.status, 206, `Rust R2 range read failed: HTTP ${range.status}`);
  assert.match(
    String(range.headers.get('content-range') || ''),
    new RegExp(`^bytes 0-3/${payload.length}$`),
  );
  const rangeBytes = Buffer.from(await range.arrayBuffer());
  assert.equal(Buffer.compare(rangeBytes, payload.subarray(0, 4)), 0, 'Rust R2 range bytes did not match');
  note('Rust served a byte range from the R2 object');

  // 5. Rust account deletion -> forget_media_object -> R2 DELETE.
  const deleted = await jsonRequest(server.base, '/api/account', {
    method: 'DELETE',
    cookie,
    body: { password: PASSWORD, confirm: 'DELETE' },
  });
  const deletedText = await deleted.text();
  assert.equal(
    deleted.status,
    200,
    `Rust account deletion failed: HTTP ${deleted.status} ${deletedText.slice(0, 300)}`,
  );
  accountDeleted = true;
  let objectGone = false;
  let lastR2Error = '';
  const removed = await until(async () => {
    try {
      await getObjectBytes(mediaKey);
      lastR2Error = 'object still readable (HTTP 200)';
      return false;
    } catch (error) {
      lastR2Error = `status=${error?.status ?? 'none'}`;
      objectGone = error?.status === 404;
      return objectGone;
    }
  }, 10000, 500);
  const rowAfter = await db.query('SELECT 1 FROM media WHERE id = $1', [mediaId]);
  const userAfter = await db.query('SELECT 1 FROM users WHERE username = $1', [username]);
  assert.ok(
    removed && objectGone,
    `Rust account deletion did not delete the R2 object (mediaRow=${rowAfter.rowCount}, userRow=${userAfter.rowCount}, lastR2=${lastR2Error})`,
  );
  note('Rust account deletion removed the R2 object');
  mediaKey = '';
} finally {
  if (mediaKey) {
    await deleteObject(mediaKey).catch(() => undefined);
  }
  if (db) {
    if (!accountDeleted) {
      await db.query('DELETE FROM users WHERE username = $1', [username]).catch(() => undefined);
    }
    await db.end().catch(() => undefined);
  }
  await stopServer(server);
  if (database?.admin) {
    await database.admin
      .query(`DROP DATABASE IF EXISTS "${database.dbName}" WITH (FORCE)`)
      .catch(() => undefined);
    await database.admin.end().catch(() => undefined);
  }
}

console.log(`live Rust vendor check passed (${checks} checks)`);
