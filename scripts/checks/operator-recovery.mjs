/**
 * Operator recovery checks. These run against a throwaway database and a local
 * server, so no live account is touched.
 *
 *   DATABASE_URL=... npm run check:operator-recovery
 *
 * The test creates `cove_operator_recovery`, runs the real recovery command,
 * signs in through the API, and checks the session and two-factor state.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import WebSocket from 'ws';

let PORT = 0;
let STUB_PORT = 0;
let base = '';
const root = path.resolve(import.meta.dirname, '..', '..');
const DB_NAME = 'cove_operator_recovery';
const OPERATOR = 'recovery_operator';
const OLD_PASSWORD = 'operator-old-password-123';
const NEW_PASSWORD = 'operator-new-password-456';
const SHORT_PASSWORD = 'short';
const BUS_SECRET = 'operator-recovery-bus-secret-123456';

let failures = 0;
let server = null;
let stub = null;
let testDb = null;
let clientSocket = null;
let serverLog = '';

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`ok   ${name}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${name}${detail ? ` - ${detail}` : ''}`);
}

function hashPassword(plain) {
  const prehash = crypto.createHash('sha256').update(plain, 'utf8').digest('base64');
  return `sha256$${bcrypt.hashSync(prehash, 12)}`;
}

const databaseUrl = String(process.env.DATABASE_URL ?? '').trim();
if (!databaseUrl) {
  console.error('Error: DATABASE_URL is required.');
  process.exit(1);
}
const testUrl = (() => {
  const url = new URL(databaseUrl);
  url.pathname = `/${DB_NAME}`;
  return url.toString();
})();
const localDb = /127\.0\.0\.1|localhost/.test(databaseUrl);
const ssl = localDb ? false : { rejectUnauthorized: false };

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function prepareDatabase() {
  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: databaseUrl, ssl });
  await admin.connect();
  const exists = await admin.query('SELECT 1 AS ok FROM pg_database WHERE datname = $1', [DB_NAME]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();

  const fresh = new pg.Client({ connectionString: testUrl, ssl });
  await fresh.connect();
  await fresh.query('DROP SCHEMA IF EXISTS public CASCADE');
  await fresh.query('CREATE SCHEMA public');
  await fresh.end();
}

function startServer() {
  server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      COVE_PORT: String(PORT),
      PORT: String(PORT),
      DATABASE_URL: testUrl,
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      SITE_ORIGIN: base,
      TURNSTILE_SECRET_KEY: 'operator-recovery-secret',
      TURNSTILE_SITE_KEY: 'operator-recovery-site',
      TURNSTILE_VERIFY_URL: `http://127.0.0.1:${STUB_PORT}/siteverify`,
      OPERATOR_USERNAME: OPERATOR,
      COVE_PEERS: base,
      COVE_BUS_SECRET: BUS_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => (serverLog += String(chunk)));
  server.stderr.on('data', (chunk) => (serverLog += String(chunk)));
}

async function waitForHealth() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function call(method, route, { body, cookie } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      origin: base,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { text: text.slice(0, 120) };
  }
  return {
    status: res.status,
    data,
    cookie: (res.headers.getSetCookie?.() ?? []).map((one) => one.split(';')[0]).join('; '),
    text,
  };
}

function login(password) {
  return call('POST', '/api/auth/login', {
    body: { username: OPERATOR, password, turnstileToken: 'test-token' },
  });
}

function runRecovery(args, password) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/operator-recover.mjs', ...args], {
      cwd: root,
      env: {
        ...process.env,
        DATABASE_URL: testUrl,
        OPERATOR_USERNAME: OPERATOR,
        COVE_PEERS: base,
        COVE_BUS_SECRET: BUS_SECRET,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.stdin.on('error', () => {});
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(password);
  });
}

async function main() {
  // Never fight a stale local server on a fixed port. Ask the OS for two free
  // ports, then boot the test server on them.
  PORT = await freePort();
  STUB_PORT = await freePort();
  base = `http://127.0.0.1:${PORT}`;

  await prepareDatabase();

  stub = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ success: true }));
  });
  await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));

  startServer();
  const up = await waitForHealth();
  check('server boots on the throwaway database', up, serverLog.slice(-500));
  if (!up) return;

  const { default: pg } = await import('pg');
  const db = new pg.Client({ connectionString: testUrl, ssl });
  testDb = db;
  await db.connect();
  // The server says healthy after initDb, but give a cold database one more
  // moment if the table is not there yet.
  let hasUsers = false;
  for (let i = 0; i < 50; i += 1) {
    const ready = await db.query("SELECT to_regclass('public.users') AS table_name");
    if (ready.rows[0]?.table_name) {
      hasUsers = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!hasUsers) throw new Error('the server did not create the users table');
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, OPERATOR, 'Recovery Operator', hashPassword(OLD_PASSWORD), '#3ee0bb', '1234', 'offline', Date.now()],
  );

  const oldLogin = await login(OLD_PASSWORD);
  check('the old password signs in before a reset', oldLogin.status === 200, JSON.stringify(oldLogin.data).slice(0, 120));
  const oldCookie = oldLogin.cookie;
  check('the old session works before a reset', (await call('GET', '/api/me', { cookie: oldCookie })).status === 200);

  clientSocket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, {
    headers: { Cookie: oldCookie, Origin: base },
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the live socket did not open')), 5_000);
    clientSocket.on('message', (raw) => {
      if (JSON.parse(String(raw)).type === 'ready') {
        clearTimeout(timer);
        resolve();
      }
    });
    clientSocket.on('error', reject);
  });
  const socketClosed = new Promise((resolve) => {
    clientSocket.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });

  const wrongConfirm = await runRecovery(['--set-password', '--confirm', `not_${OPERATOR}`], NEW_PASSWORD);
  check('a wrong confirmation is refused', wrongConfirm.code !== 0, `exit ${wrongConfirm.code}`);
  check('a wrong confirmation does not change the password', (await login(OLD_PASSWORD)).status === 200);
  check('a wrong confirmation keeps the old session', (await call('GET', '/api/me', { cookie: oldCookie })).status === 200);

  const short = await runRecovery(['--set-password', '--confirm', OPERATOR], SHORT_PASSWORD);
  check('a short password is refused', short.code !== 0, `exit ${short.code}`);
  check('a short password does not change the password', (await login(OLD_PASSWORD)).status === 200);
  check('a short password keeps the old session', (await call('GET', '/api/me', { cookie: oldCookie })).status === 200);

  await db.query(
    `UPDATE users SET totp_enabled = TRUE, totp_secret = $1, recovery_codes = $2 WHERE username = $3`,
    ['TESTSECRET', JSON.stringify(['HASHED-CODE']), OPERATOR],
  );

  const reset = await runRecovery(['--set-password', '--confirm', OPERATOR, '--clear-2fa'], NEW_PASSWORD);
  check('the recovery command succeeds', reset.code === 0, `exit ${reset.code}: ${reset.err.slice(-200)}`);
  check('the new password is never printed', !reset.out.includes(NEW_PASSWORD) && !reset.err.includes(NEW_PASSWORD));
  check('the command reports cleared two-factor', /two-factor.*cleared/i.test(reset.out), reset.out.slice(-200));
  check('the command reports the closed socket', /Live sockets closed: 1 on 1\/1 machines/.test(reset.out), reset.out.slice(-200));

  const socketClose = await Promise.race([
    socketClosed,
    new Promise((resolve) => setTimeout(() => resolve({ code: 'timeout' }), 4_000)),
  ]);
  check('the live socket is closed', socketClose.code === 4401, JSON.stringify(socketClose));

  check('the old password is refused after the reset', (await login(OLD_PASSWORD)).status === 401);
  check('the saved session is deleted', (await call('GET', '/api/me', { cookie: oldCookie })).status === 401);

  const newLogin = await login(NEW_PASSWORD);
  check('the new password signs in', newLogin.status === 200 && newLogin.data?.user?.username === OPERATOR, JSON.stringify(newLogin.data).slice(0, 120));
  check('the new password does not ask for two-factor', newLogin.data?.twoFactor !== true);
  check('the new session works', (await call('GET', '/api/me', { cookie: newLogin.cookie })).status === 200);

  const row = (
    await db.query(
      'SELECT totp_enabled, totp_secret, recovery_codes FROM users WHERE username = $1',
      [OPERATOR],
    )
  ).rows[0];
  check(
    'two-factor and recovery codes are cleared',
    row?.totp_enabled === false && row?.totp_secret === null && row?.recovery_codes === null,
    JSON.stringify(row),
  );

  await db.end();
  testDb = null;
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  if (serverLog) console.error(serverLog.slice(-800));
} finally {
  if (testDb) await testDb.end().catch(() => {});
  if (clientSocket && clientSocket.readyState === WebSocket.OPEN) clientSocket.close();
  if (stub) stub.close();
  if (server) {
    // Wait for the server to close its pool. Dropping the database while its
    // last connection is still open leaves the throwaway database behind.
    const exited = new Promise((resolve) => {
      if (server.exitCode !== null) resolve();
      else server.once('exit', resolve);
    });
    server.kill('SIGTERM');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
    if (server.exitCode === null) {
      server.kill('SIGKILL');
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    }
  }

  try {
    const { default: pg } = await import('pg');
    const admin = new pg.Client({ connectionString: databaseUrl, ssl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  } catch (error) {
    console.error(`Could not remove ${DB_NAME}: ${error instanceof Error ? error.message : error}`);
  }
}

console.log(failures === 0 ? 'all operator recovery checks passed' : `${failures} operator recovery check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
