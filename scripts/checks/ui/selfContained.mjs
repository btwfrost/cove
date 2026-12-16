// A throwaway database and real server for one UI check run.
//
// Uses the configured Postgres like check:features. A remote database needs
// COVE_UI_TEST=1, so a stray environment cannot create or drop a database on
// a live site by accident.
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const LOCAL = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OPERATOR_USERNAME = 'ui_operator';
const OPERATOR_PASSWORD = 'Cove-ui-operator-2026';

function createOperator(testUrl, base) {
  return new Promise((resolve, reject) => {
    const seed = spawn(process.execPath, ['scripts/create-operator.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: testUrl.toString(),
        OPERATOR_USERNAME,
        SITE_ORIGIN: base,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    const onError = (error) => reject(new Error(`could not make the UI operator: ${error.message}`));
    seed.on('error', onError);
    seed.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    seed.stderr.on('data', (chunk) => {
      output += String(chunk);
    });
    seed.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`could not make the UI operator (exit ${code}):\n${output.slice(-2000)}`));
    });
    seed.stdin.end(`${OPERATOR_PASSWORD}\n`);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function startSelfContainedServer() {
  const databaseUrl = String(process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL is not set. Set UI_BASE to use a running server, or set DATABASE_URL to a local test Postgres.',
    );
  }
  if (!LOCAL.test(databaseUrl) && process.env.COVE_UI_TEST !== '1') {
    throw new Error(
      'DATABASE_URL is not local. Set COVE_UI_TEST=1 to allow a throwaway UI test database there, or set UI_BASE.',
    );
  }

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dbName = `cove_ui_${process.pid}_${Date.now().toString(36)}`;
  const testUrl = new URL(databaseUrl);
  testUrl.pathname = `/${dbName}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  let child = null;
  let logs = '';
  let stopped = false;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(1500)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await admin
      .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      .catch(() => undefined);
    await admin.end().catch(() => undefined);
  };

  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } catch (error) {
    await admin.end().catch(() => undefined);
    throw new Error(`could not make the UI test database: ${error.message}`);
  }

  try {
    child = spawn(process.execPath, ['server/index.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: testUrl.toString(),
        COVE_PORT: String(port),
        PORT: String(port),
        HOST: '127.0.0.1',
        NODE_ENV: 'test',
        ALLOW_SIGNUP: 'true',
        COVE_EMAIL_DEBUG: '1',
        MAILJET_API_KEY: '',
        MAILJET_SECRET_KEY: '',
        MAIL_API_KEY: '',
        MAIL_SECRET_API: '',
        TURNSTILE_SECRET_KEY: '',
        TURNSTILE_SITE_KEY: '',
        SITE_ORIGIN: base,
        OPERATOR_USERNAME,
        COVE_RING_TIMEOUT_MS: '1500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => {
      logs += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      logs += String(chunk);
    });
    child.on('error', (error) => {
      logs += `spawn error: ${error.message}\n`;
    });

    let ready = false;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(`${base}/api/config`);
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        /* still starting */
      }
      await sleep(100);
    }
    if (!ready) {
      const tail = logs.slice(-3000);
      throw new Error(`the UI test server did not start:\n${tail}`);
    }
    await createOperator(testUrl, base);
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    base,
    dbName,
    stop,
    operator: { username: OPERATOR_USERNAME, password: OPERATOR_PASSWORD },
  };
}

export { startSelfContainedServer };
