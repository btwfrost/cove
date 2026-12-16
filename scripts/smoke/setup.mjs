/**
 * Server and database setup for the smoke checks.
 * Resets a throwaway database, starts the Cloudflare stub and spawns the app.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

// A second local project can already hold the default port. Keep 8899 for
// normal runs, but allow a free pair when the machine is busy.
const PORT = Number(process.env.SMOKE_PORT) || 8899;
const STUB_PORT = Number(process.env.SMOKE_STUB_PORT) || PORT - 1;
const base = `http://127.0.0.1:${PORT}`;
// The smoke run uses its own database (cove_test), reset at the start, so the
// real data in `cove` is never touched.
const testUrl = (() => {
  const url = new URL(String(process.env.DATABASE_URL ?? '').replace(/:\/\//, '://'));
  url.pathname = '/cove_test';
  return url.toString();
})();

async function resetTestDatabase() {
  const { default: pg } = await import('pg');
  // Neon needs TLS; a CI Postgres container does not.
  const local = /127.0.0.1|localhost/.test(String(process.env.DATABASE_URL));
  const ssl = local ? false : { rejectUnauthorized: false };
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl });
  await admin.connect();
  const exists = await admin.query('SELECT 1 AS ok FROM pg_database WHERE datname = $1', [
    'cove_test',
  ]);
  if (exists.rowCount === 0) await admin.query('CREATE DATABASE cove_test');
  await admin.end();

  const test = new pg.Client({ connectionString: testUrl, ssl });
  await test.connect();
  await test.query('DROP SCHEMA IF EXISTS public CASCADE');
  await test.query('CREATE SCHEMA public');
  await test.end();
}

// Stand-in for Cloudflare's TURN and Turnstile endpoints, so the wiring is
// tested without touching a real account.
async function startStubServer() {
  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/siteverify') {
        const params = new URLSearchParams(raw);
        if (params.get('secret') !== 'test-secret') {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, 'error-codes': ['invalid-input-secret'] }));
          return;
        }
        res.end(
          JSON.stringify(
            params.get('response') === 'good-token'
              ? { success: true }
              : { success: false, 'error-codes': ['invalid-input-response'] },
          ),
        );
        return;
      }
      if (req.url === '/v1/turn/keys/test-key/credentials/generate-ice-servers') {
        if (req.headers.authorization !== 'Bearer test-token') {
          res.statusCode = 401;
          res.end('{}');
          return;
        }
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            iceServers: [
              { urls: ['stun:stun.cloudflare.com:3478'] },
              {
                urls: [
                  'turn:turn.cloudflare.com:3478?transport=udp',
                  'turns:turn.cloudflare.com:5349?transport=tcp',
                ],
                username: 'cf-user',
                credential: 'cf-credential',
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));
  return stub;
}

function startServer() {
  const server = spawn(process.execPath, ['--env-file-if-exists=.env', 'server/index.mjs'], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      COVE_PORT: String(PORT),
      DATABASE_URL: testUrl,
      HOST: '127.0.0.1',
      ALLOW_SIGNUP: 'true',
      NODE_ENV: 'test',
      TRUST_PROXY: 'true',
      SITE_ORIGIN: `http://127.0.0.1:${PORT}`,
      STUN_URLS: 'stun:stun.l.google.com:19302',
      TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
      TURN_USERNAME: 'cove-turn',
      TURN_PASSWORD: 'smoke-turn-secret',
      CF_TURN_KEY_ID: 'test-key',
      CF_TURN_KEY_API_TOKEN: 'test-token',
      CF_TURN_API_BASE: `http://127.0.0.1:${STUB_PORT}`,
      TURNSTILE_SECRET_KEY: 'test-secret',
      TURNSTILE_SITE_KEY: 'test-site-key',
      TURNSTILE_VERIFY_URL: `http://127.0.0.1:${STUB_PORT}/siteverify`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (chunk) => {
    serverLog += String(chunk);
  });
  server.stderr.on('data', (chunk) => {
    serverLog += String(chunk);
  });
  return { server, getLog: () => serverLog };
}

export { PORT, STUB_PORT, base, testUrl, resetTestDatabase, startStubServer, startServer };
