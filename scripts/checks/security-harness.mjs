// Lifecycle and HTTP helpers for the security checks: a temporary database, a
// stub Turnstile verifier, the app server, and cleanup on every exit path.
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

export function envPort(name) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
}

export async function databaseClient(connectionString = process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  const local = /127\.0\.0\.1|localhost/.test(String(connectionString));
  const ssl = local ? false : { rejectUnauthorized: false };
  return new pg.Client({ connectionString, ssl });
}

async function prepareDatabase(dbName) {
  const admin = await databaseClient();
  await admin.connect();
  const exists = await admin.query('SELECT 1 AS ok FROM pg_database WHERE datname = $1', [dbName]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
}

async function dropDatabase(dbName) {
  try {
    const admin = await databaseClient();
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  } catch {
    /* best effort */
  }
}

async function waitForHealth(base, server) {
  for (let i = 0; i < 100; i += 1) {
    if (server.exitCode !== null) return false;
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

async function call(base, method, route, { body, cookie, headers = {}, raw } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      origin: base,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : raw,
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
    text,
    cookie: (res.headers.getSetCookie?.() ?? []).map((one) => one.split(';')[0]).join('; '),
    setCookie: res.headers.getSetCookie?.() ?? [],
    headers: res.headers,
  };
}

// Sends only the headers (plus the declared length) and waits for an answer.
// A route that buffers the body first would hang until the timeout.
function uploadStatusBeforeBody(base, route, cookie, declaredBytes) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${base}${route}`,
      {
        method: 'POST',
        timeout: 3000,
        headers: {
          origin: base,
          cookie,
          'content-type': 'application/octet-stream',
          'content-length': String(declaredBytes),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          req.destroy();
          resolve(res.statusCode);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('upload guard timed out'));
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

export async function startHarness({ port, dbName, testUrl, operatorName }) {
  const base = `http://127.0.0.1:${port}`;
  let server = null;
  let stub = null;
  let serverLog = '';
  let stopped = false;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (server) server.kill();
    if (stub) stub.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await dropDatabase(dbName);
  };

  try {
    await prepareDatabase(dbName);
    stub = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: true }));
    });
    await new Promise((resolve, reject) => {
      stub.once('error', reject);
      stub.listen(0, '127.0.0.1', resolve);
    });
    const stubAddress = stub.address();
    const stubPort = typeof stubAddress === 'object' && stubAddress ? stubAddress.port : 0;

    server = spawn(process.execPath, ['--env-file-if-exists=.env', 'server/index.mjs'], {
      cwd: path.resolve(import.meta.dirname, '..', '..'),
      env: {
        ...process.env,
        PORT: String(port),
        COVE_PORT: String(port),
        DATABASE_URL: testUrl,
        HOST: '127.0.0.1',
        ALLOW_SIGNUP: 'true',
        NODE_ENV: 'test',
        TRUST_PROXY: 'true',
        SITE_ORIGIN: base,
        TURNSTILE_SECRET_KEY: 'security-secret',
        TURNSTILE_SITE_KEY: 'security-site-key',
        TURNSTILE_VERIFY_URL: `http://127.0.0.1:${stubPort}/siteverify`,
        OPERATOR_USERNAME: operatorName,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (chunk) => (serverLog += String(chunk)));
    server.stderr.on('data', (chunk) => (serverLog += String(chunk)));

    if (!(await waitForHealth(base, server))) {
      throw new Error(`server did not boot: ${serverLog.slice(-400)}`);
    }
    return {
      base,
      call: (method, route, options) => call(base, method, route, options),
      uploadStatusBeforeBody: (route, cookie, declaredBytes) =>
        uploadStatusBeforeBody(base, route, cookie, declaredBytes),
      get serverLog() {
        return serverLog;
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
