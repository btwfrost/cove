// Sends the same config and signed-in account requests to the Node server and
// the Rust server against one database and compares statuses and JSON bodies.
// Run `cargo test` in rust/ first so the Rust binary and schema exist.
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { codeFor } from '../../server/totp.mjs';

const source = String(process.env.DATABASE_URL ?? '').trim();
if (!source) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(source);
if (!local && process.env.COVE_MIGRATION_TEST !== '1') {
  console.error('Use a disposable local Postgres, or set COVE_MIGRATION_TEST=1 for a disposable test database.');
  process.exit(1);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const candidates = [
  path.join(root, 'rust', 'target', 'debug', 'cove-server'),
  `${path.join(root, 'rust', 'target', 'debug', 'cove-server')}.exe`,
];
const rustBinary = candidates.find((candidate) => fs.existsSync(candidate));
if (!rustBinary) {
  console.error('The Rust server binary is missing. Run cargo test in rust/ first.');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Remove local or host config values so each scenario sets the same values on
// both servers.
const baseEnv = { ...process.env };
for (const key of [
  'SITE_ORIGIN',
  'SUPPORT_EMAIL',
  'OPERATOR_NAME',
  'TURNSTILE_SECRET_KEY',
  'TURNSTILE_SITE_KEY',
  'BREVO_API_KEY',
  'MAIL_FROM',
  'COVE_EMAIL_DEBUG',
]) {
  delete baseEnv[key];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function startServer(name, command, args, port, extraEnv) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...baseEnv, HOST: '127.0.0.1', COVE_PORT: String(port), DATABASE_URL: source, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  let spawnError = null;
  const add = (chunk) => {
    log = `${log}${chunk}`.slice(-8000);
  };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  child.on('error', (error) => {
    spawnError = error;
    add(`spawn error: ${error.message}\n`);
  });
  return { name, child, port, logs: () => log, spawnError: () => spawnError };
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return;
  server.child.kill();
  for (let attempt = 0; attempt < 30 && server.child.exitCode === null; attempt += 1) {
    await sleep(100);
  }
  if (server.child.exitCode === null) server.child.kill('SIGKILL');
}

function requestApi(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers, timeout: 10_000, agent: false },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => {
          try {
            resolve({
              status: response.statusCode,
              body: text ? JSON.parse(text) : null,
              headers: response.headers,
            });
          } catch (error) {
            reject(new Error(`${pathname} did not return JSON (${response.statusCode}): ${text.slice(0, 200)}: ${error.message}`));
          }
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error(`${pathname} timed out`)));
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function requestJson(port, pathname, headers = {}) {
  return requestApi(port, pathname, { headers });
}

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function splitCookie(value) {
  const [pair, ...attrs] = String(value ?? '').split(';').map((part) => part.trim()).filter(Boolean);
  const index = pair.indexOf('=');
  return {
    name: pair.slice(0, index),
    pair,
    value: pair.slice(index + 1),
    attrs: attrs.sort(),
  };
}

async function waitReady(server) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.spawnError()) {
      throw new Error(`${server.name} could not start: ${server.spawnError().message}`);
    }
    if (server.child.exitCode !== null) {
      throw new Error(`${server.name} exited early (${server.child.exitCode}):\n${server.logs()}`);
    }
    try {
      const response = await requestJson(server.port, '/api/health');
      if (response.status === 200) return;
    } catch {
      /* the server is still starting */
    }
    await sleep(200);
  }
  throw new Error(`${server.name} did not answer in time:\n${server.logs()}`);
}

async function compare(label, nodePort, rustPort, pathname, headers) {
  const [nodeAnswer, rustAnswer] = await Promise.all([
    requestJson(nodePort, pathname, headers),
    requestJson(rustPort, pathname, headers),
  ]);
  assert.equal(
    rustAnswer.status,
    nodeAnswer.status,
    `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
  );
  assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust JSON differs from Node`);
  console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
}

async function compareTwoFactorLogin(nodePort, rustPort) {
  const requestHeaders = {
    'content-type': 'application/json',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) CoveDesktop/1.0.20',
  };
  const loginBody = JSON.stringify({ username: twoFactorUsername, password: loginPassword });
  const [nodeStart, rustStart] = await Promise.all([
    requestApi(nodePort, '/api/auth/login', { method: 'POST', headers: requestHeaders, body: loginBody }),
    requestApi(rustPort, '/api/auth/login', { method: 'POST', headers: requestHeaders, body: loginBody }),
  ]);
  assert.equal(rustStart.status, nodeStart.status, '2FA login start status matches Node');
  assert.equal(nodeStart.status, 200, `Node 2FA login start failed: ${JSON.stringify(nodeStart.body)}`);
  assert.equal(nodeStart.body.twoFactor, true);
  assert.equal(rustStart.body.twoFactor, true, 'Rust asks for the second factor');
  assert.ok(nodeStart.body.challenge, 'Node returned a challenge');
  assert.ok(rustStart.body.challenge, 'Rust returned a challenge');
  assert.equal(headerValue(rustStart.headers, 'set-cookie'), headerValue(nodeStart.headers, 'set-cookie'));
  console.log('ok  2fa start: Node and Rust match (status 200)');

  const [nodeBad, rustBad] = await Promise.all([
    requestApi(nodePort, '/api/auth/2fa', {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({ challenge: nodeStart.body.challenge, code: '000000' }),
    }),
    requestApi(rustPort, '/api/auth/2fa', {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({ challenge: rustStart.body.challenge, code: '000000' }),
    }),
  ]);
  assert.equal(rustBad.status, nodeBad.status, 'wrong 2FA code status matches Node');
  assert.equal(nodeBad.status, 401);
  assert.deepEqual(rustBad.body, nodeBad.body, 'wrong 2FA code JSON matches Node');
  assert.equal(headerValue(rustBad.headers, 'set-cookie'), headerValue(nodeBad.headers, 'set-cookie'));

  const [nodeDone, rustDone] = await Promise.all([
    requestApi(nodePort, '/api/auth/2fa', {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({ challenge: nodeStart.body.challenge, code: codeFor(twoFactorSecret) }),
    }),
    requestApi(rustPort, '/api/auth/2fa', {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({ challenge: rustStart.body.challenge, code: codeFor(twoFactorSecret) }),
    }),
  ]);
  assert.equal(rustDone.status, nodeDone.status, '2FA code status matches Node');
  assert.equal(nodeDone.status, 200, `Node 2FA code failed: ${JSON.stringify(nodeDone.body)}`);
  assert.deepEqual(rustDone.body, nodeDone.body, '2FA code JSON differs from Node');
  const nodeCookie = splitCookie(headerValue(nodeDone.headers, 'set-cookie'));
  const rustCookie = splitCookie(headerValue(rustDone.headers, 'set-cookie'));
  assert.equal(rustCookie.name, nodeCookie.name, '2FA cookie name matches Node');
  assert.ok(nodeCookie.value.length > 20);
  assert.ok(rustCookie.value.length > 20);
  assert.deepEqual(rustCookie.attrs, nodeCookie.attrs, '2FA cookie attributes match Node');
  console.log('ok  2fa code: Node and Rust match (status 200)');

  const [nodeMe, rustMe] = await Promise.all([
    requestApi(nodePort, '/api/me', { headers: { cookie: `cove_session=${nodeCookie.value}` } }),
    requestApi(rustPort, '/api/me', { headers: { cookie: `cove_session=${rustCookie.value}` } }),
  ]);
  assert.equal(rustMe.status, nodeMe.status, '2FA session /api/me status matches Node');
  assert.equal(nodeMe.status, 200);
  assert.deepEqual(rustMe.body, nodeMe.body, '2FA session /api/me differs from Node');

  const [nodeLogout, rustLogout] = await Promise.all([
    requestApi(nodePort, '/api/auth/logout', {
      method: 'POST',
      headers: { cookie: `cove_session=${nodeCookie.value}` },
    }),
    requestApi(rustPort, '/api/auth/logout', {
      method: 'POST',
      headers: { cookie: `cove_session=${rustCookie.value}` },
    }),
  ]);
  assert.equal(rustLogout.status, nodeLogout.status, '2FA logout status matches Node');
  assert.equal(nodeLogout.status, 200);
  assert.deepEqual(rustLogout.body, nodeLogout.body, '2FA logout JSON matches Node');
  const nodeCleared = splitCookie(headerValue(nodeLogout.headers, 'set-cookie'));
  const rustCleared = splitCookie(headerValue(rustLogout.headers, 'set-cookie'));
  assert.deepEqual(rustCleared.attrs, nodeCleared.attrs, '2FA cleared cookie attrs match Node');
  assert.equal(rustCleared.value, '');
}

async function compareLoginAndLogout(nodePort, rustPort) {
  const requestHeaders = {
    'content-type': 'application/json',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) CoveDesktop/1.0.20',
  };
  const loginBody = JSON.stringify({ username: loginUsername, password: loginPassword });
  const [nodeLogin, rustLogin] = await Promise.all([
    requestApi(nodePort, '/api/auth/login', { method: 'POST', headers: requestHeaders, body: loginBody }),
    requestApi(rustPort, '/api/auth/login', { method: 'POST', headers: requestHeaders, body: loginBody }),
  ]);
  assert.equal(rustLogin.status, nodeLogin.status, 'login status matches Node');
  assert.equal(nodeLogin.status, 200, `Node login failed: ${JSON.stringify(nodeLogin.body)}`);
  assert.deepEqual(rustLogin.body, nodeLogin.body, 'login JSON differs from Node');
  assert.equal(rustLogin.body.user.username, loginUsername);
  assert.equal(rustLogin.body.user.plan, 'plus');
  const nodeCookie = splitCookie(headerValue(nodeLogin.headers, 'set-cookie'));
  const rustCookie = splitCookie(headerValue(rustLogin.headers, 'set-cookie'));
  assert.equal(nodeCookie.name, 'cove_session');
  assert.equal(rustCookie.name, nodeCookie.name, 'cookie name matches Node');
  assert.ok(nodeCookie.value.length > 20, 'Node login set a session token');
  assert.ok(rustCookie.value.length > 20, 'Rust login set a session token');
  assert.deepEqual(rustCookie.attrs, nodeCookie.attrs, 'cookie attributes match Node');
  console.log('ok  login: Node and Rust match (status 200)');

  const [nodeMe, rustMe] = await Promise.all([
    requestApi(nodePort, '/api/me', { headers: { cookie: `cove_session=${nodeCookie.value}` } }),
    requestApi(rustPort, '/api/me', { headers: { cookie: `cove_session=${rustCookie.value}` } }),
  ]);
  assert.equal(rustMe.status, nodeMe.status, 'login session /api/me status matches Node');
  assert.equal(nodeMe.status, 200);
  assert.deepEqual(rustMe.body, nodeMe.body, 'login session /api/me differs from Node');

  const wrongBody = JSON.stringify({ username: loginUsername, password: 'wrong-password' });
  const [nodeWrong, rustWrong] = await Promise.all([
    requestApi(nodePort, '/api/auth/login', { method: 'POST', headers: requestHeaders, body: wrongBody }),
    requestApi(rustPort, '/api/auth/login', { method: 'POST', headers: requestHeaders, body: wrongBody }),
  ]);
  assert.equal(rustWrong.status, nodeWrong.status, 'wrong password status matches Node');
  assert.equal(nodeWrong.status, 401);
  assert.deepEqual(rustWrong.body, nodeWrong.body, 'wrong password JSON matches Node');
  assert.equal(headerValue(rustWrong.headers, 'set-cookie'), headerValue(nodeWrong.headers, 'set-cookie'));

  const [nodeLogout, rustLogout] = await Promise.all([
    requestApi(nodePort, '/api/auth/logout', {
      method: 'POST',
      headers: { cookie: `cove_session=${nodeCookie.value}` },
    }),
    requestApi(rustPort, '/api/auth/logout', {
      method: 'POST',
      headers: { cookie: `cove_session=${rustCookie.value}` },
    }),
  ]);
  assert.equal(rustLogout.status, nodeLogout.status, 'logout status matches Node');
  assert.equal(nodeLogout.status, 200);
  assert.deepEqual(rustLogout.body, nodeLogout.body, 'logout JSON matches Node');
  assert.equal(nodeLogout.body.ok, true);
  const nodeCleared = splitCookie(headerValue(nodeLogout.headers, 'set-cookie'));
  const rustCleared = splitCookie(headerValue(rustLogout.headers, 'set-cookie'));
  assert.equal(rustCleared.name, nodeCleared.name, 'cleared cookie name matches Node');
  assert.equal(nodeCleared.value, '');
  assert.equal(rustCleared.value, '', 'logout clears the cookie value');
  assert.deepEqual(rustCleared.attrs, nodeCleared.attrs, 'cleared cookie attributes match Node');
  console.log('ok  logout: Node and Rust match (status 200)');

  const [nodeAfter, rustAfter] = await Promise.all([
    requestApi(nodePort, '/api/me', { headers: { cookie: `cove_session=${nodeCookie.value}` } }),
    requestApi(rustPort, '/api/me', { headers: { cookie: `cove_session=${rustCookie.value}` } }),
  ]);
  assert.equal(rustAfter.status, nodeAfter.status, 'signed out /api/me status matches Node');
  assert.equal(nodeAfter.status, 401);
  assert.deepEqual(rustAfter.body, nodeAfter.body, 'signed out /api/me JSON matches Node');
}

const stamp = `${Date.now().toString(36)}_${process.pid}`;
const userId = `rust-contract-${stamp}`;
const username = `rust_contract_${stamp}`;
const token = `rust-contract-token-${stamp}`;
const loginId = `rust-login-contract-${stamp}`;
const loginUsername = `rust_login_contract_${stamp}`;
const loginEmail = `${loginUsername}@example.test`;
const loginPassword = 'RustParityPass!234';
const loginPrepared = crypto.createHash('sha256').update(loginPassword, 'utf8').digest('base64');
const loginHash = `sha256$${bcrypt.hashSync(loginPrepared, 4)}`;
const twoFactorId = `rust-twofactor-contract-${stamp}`;
const twoFactorUsername = `rust_twofactor_contract_${stamp}`;
const twoFactorEmail = `${twoFactorUsername}@example.test`;
const twoFactorSecret = 'JBSWY3DPEHPK3PXP';
const scenarios = [
  { label: 'default config', env: {} },
  {
    label: 'custom config',
    env: {
      SITE_ORIGIN: 'https://Chat.Example:8443/',
      OPERATOR_NAME: '  Example Team  ',
      TURNSTILE_SECRET_KEY: 'secret',
      TURNSTILE_SITE_KEY: 'site-key',
      BREVO_API_KEY: 'brevo-key',
    },
  },
  {
    label: 'scheme-less origin',
    env: { SITE_ORIGIN: 'chat.example.test', COVE_EMAIL_DEBUG: '1' },
  },
];
let client = null;
let activeServers = [];
let failed = false;

try {
  client = new pg.Client({ connectionString: source, ssl: local ? false : { rejectUnauthorized: true } });
  await client.connect();
  await client.query(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        accent, bio, custom_status_text, custom_status_emoji, totp_enabled, avatar_media_id,
        banner_media_id, background_media_id, email, email_verified, pending_email, plan,
        plan_renews_at, stripe_customer_id, stripe_subscription_id, onboarding_dismissed_at)
     VALUES
       ($1, $2, 'Contract Ada', 'x', '#112233', '9876', 'idle', $3, '#ff00aa',
        'Compare Node and Rust', 'Heads down', '🎧', TRUE, 'avatar-1', NULL, 'bg-2',
        $4, TRUE, NULL, 'pro', $5, 'cus_rust', 'sub_rust', $5)`,
    [userId, username, Date.now(), `${username}@example.test`, 1_700_000_000_000],
  );
  await client.query(
    `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
     VALUES ($1, $2, $3, 'contract', 0)`,
    [token, userId, Date.now()],
  );
  await client.query(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        email, email_verified, plan, is_bot)
     VALUES
       ($1, $2, 'Contract Login', $3, '#445566', '1234', 'online', $4, $5, TRUE, 'plus', FALSE)`,
    [loginId, loginUsername, loginHash, Date.now(), loginEmail],
  );
  await client.query(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        email, email_verified, plan, is_bot, totp_enabled, totp_secret)
     VALUES
       ($1, $2, 'Contract Two Factor', $3, '#778899', '2468', 'online', $4, $5, TRUE, 'free', FALSE, TRUE, $6)`,
    [twoFactorId, twoFactorUsername, loginHash, Date.now(), twoFactorEmail, twoFactorSecret],
  );

  const headers = {
    cookie: `cove_session=${token}`,
    'user-agent': 'Mozilla/5.0 CoveDesktop/1.0.10 Windows',
  };
  for (const scenario of scenarios) {
    const nodePort = await freePort();
    const rustPort = await freePort();
    const nodeServer = startServer('Node', process.execPath, ['server/index.mjs'], nodePort, scenario.env);
    const rustServer = startServer('Rust', rustBinary, [], rustPort, scenario.env);
    activeServers = [nodeServer, rustServer];
    try {
      await Promise.all([waitReady(nodeServer), waitReady(rustServer)]);
      await compare(`config (${scenario.label})`, nodePort, rustPort, '/api/config', headers);
      if (scenario.label === 'default config') {
        await compare('account', nodePort, rustPort, '/api/me', headers);
        await compare('signed out', nodePort, rustPort, '/api/me', {});
        await compareLoginAndLogout(nodePort, rustPort);
        await compareTwoFactorLogin(nodePort, rustPort);
      }
    } finally {
      await Promise.all([stopServer(nodeServer), stopServer(rustServer)]);
      activeServers = [];
    }
  }
  console.log('Rust account contract matches Node.');
} catch (error) {
  failed = true;
  console.error(`Rust account contract check failed: ${error.message}`);
  for (const server of activeServers) {
    if (server.logs()) console.error(`--- ${server.name} log ---\n${server.logs()}`);
  }
} finally {
  await Promise.all(activeServers.map(stopServer));
  if (client) {
    await client
      .query('DELETE FROM users WHERE id = $1 OR id = $2 OR id = $3', [
        userId,
        loginId,
        twoFactorId,
      ])
      .catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
process.exit(failed ? 1 : 0);
