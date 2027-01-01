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
import zlib from 'node:zlib';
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
  'OPERATOR_USERNAME',
  'TURNSTILE_SECRET_KEY',
  'TURNSTILE_SITE_KEY',
  'BREVO_API_KEY',
  'MAIL_FROM',
  'COVE_EMAIL_DEBUG',
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'R2_ENDPOINT',
  'NODE_ENV',
  'COVE_RATE_LIMIT',
  'COVE_ANALYTICS',
  'TRUST_PROXY',
  'COVE_TRUST_FORWARDED',
  'VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'VAPID_SUBJECT',
  'CF_TURN_KEY_ID',
  'CF_TURN_KEY_API_TOKEN',
  'CF_TURN_TTL',
  'CF_TURN_API_BASE',
  'STUN_URLS',
  'TURN_URLS',
  'TURN_USERNAME',
  'TURN_PASSWORD',
  'STRIPE_API',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_API_BASE',
  'SFU_URL',
  'SFU_API_KEY',
  'SFU_API_SECRET',
  'DISCORD_API_BASE',
  'DISCORD_MEDIA_BASE',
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

function addAuthOrigin(port, pathname, method, headers) {
  const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());
  const authRoute = pathname.toLowerCase() === '/api/auth' || pathname.toLowerCase().startsWith('/api/auth/');
  if (
    !safeMethod &&
    authRoute &&
    !Object.keys(headers).some((name) => name.toLowerCase() === 'origin')
  ) {
    headers.origin = `http://127.0.0.1:${port}`;
  }
}

function requestApi(port, pathname, { method = 'GET', headers = {}, body, autoOrigin = true } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers };
    if (autoOrigin) addAuthOrigin(port, pathname, method, requestHeaders);
    if (body !== undefined) {
      const hasLength = Object.keys(requestHeaders).some(
        (name) => name.toLowerCase() === 'content-length',
      );
      if (!hasLength) {
        requestHeaders['content-length'] = String(
          Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body)),
        );
      }
    }
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: requestHeaders,
        timeout: 10_000,
        agent: false,
      },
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

function rawRequest(port, pathname, { method = 'GET', headers = {}, body, autoOrigin = true } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers };
    if (autoOrigin) addAuthOrigin(port, pathname, method, requestHeaders);
    const request = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: requestHeaders, timeout: 10_000, agent: false },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error(`${pathname} timed out`)));
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

const API_SECURITY_HEADERS = [
  'content-type',
  'cache-control',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'x-dns-prefetch-control',
  'x-permitted-cross-domain-policies',
  'origin-agent-cluster',
  'permissions-policy',
  'content-security-policy',
];

function pickHeaders(headers, names) {
  const out = {};
  for (const name of names) {
    if (headers[name] !== undefined) out[name] = String(headers[name]);
  }
  return out;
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

  // Both servers share one account, and a TOTP step is single-use. Use the
  // current step for Node, then the next step for Rust, in order.
  const twoFactorNow = Date.now();
  const nodeDone = await requestApi(nodePort, '/api/auth/2fa', {
    method: 'POST',
    headers: requestHeaders,
    body: JSON.stringify({ challenge: nodeStart.body.challenge, code: codeFor(twoFactorSecret, twoFactorNow) }),
  });
  const rustDone = await requestApi(rustPort, '/api/auth/2fa', {
    method: 'POST',
    headers: requestHeaders,
    body: JSON.stringify({ challenge: rustStart.body.challenge, code: codeFor(twoFactorSecret, twoFactorNow + 30_000) }),
  });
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

function postJson(port, pathname, payload, headers = {}) {
  return requestApi(port, pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

async function comparePost(label, nodePort, rustPort, pathname, nodePayload, rustPayload = nodePayload, headers = {}) {
  const [nodeAnswer, rustAnswer] = await Promise.all([
    postJson(nodePort, pathname, nodePayload, headers),
    postJson(rustPort, pathname, rustPayload, headers),
  ]);
  assert.equal(
    rustAnswer.status,
    nodeAnswer.status,
    `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
  );
  assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust JSON differs from Node`);
  console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
  return { node: nodeAnswer, rust: rustAnswer };
}

function sortedKeys(value) {
  return Object.keys(value).sort();
}

function stableUser(user) {
  const { id, username, tag, avatarColor, email, ...rest } = user;
  return rest;
}

function cookieShape(response) {
  const cookie = splitCookie(headerValue(response.headers, 'set-cookie'));
  return { name: cookie.name, hasValue: cookie.value.length > 20, attrs: cookie.attrs };
}

async function dbUserInfo(username) {
  const found = await client.query(
    'SELECT id, email, email_verified, status FROM users WHERE username = $1',
    [username],
  );
  if (found.rowCount !== 1) throw new Error(`expected one user named ${username}, got ${found.rowCount}`);
  const row = found.rows[0];
  const guildRows = await client.query(
    'SELECT id, name, icon_color, welcome_channel_id FROM guilds WHERE owner_id = $1 ORDER BY created_at',
    [row.id],
  );
  const guilds = [];
  for (const guild of guildRows.rows) {
    const channels = await client.query(
      'SELECT id, name, type, topic, position FROM channels WHERE guild_id = $1 ORDER BY position',
      [guild.id],
    );
    const invites = await client.query('SELECT code FROM invites WHERE guild_id = $1', [guild.id]);
    assert.match(guild.icon_color, /^#[0-9a-f]{6}$/i);
    guilds.push({
      name: guild.name,
      channels: channels.rows.map((channel) => [channel.name, channel.type, channel.topic, channel.position]),
      welcomeSet: channels.rows.some((channel) => channel.id === guild.welcome_channel_id),
      inviteLengths: invites.rows.map((invite) => invite.code.length).sort(),
    });
  }
  const sessions = await client.query('SELECT device FROM sessions WHERE user_id = $1 ORDER BY device', [
    row.id,
  ]);
  const events = await client.query('SELECT count(*)::int AS count FROM login_events WHERE user_id = $1', [
    row.id,
  ]);
  return {
    hasEmail: Boolean(row.email),
    emailVerified: row.email_verified,
    status: row.status,
    guilds,
    devices: sessions.rows.map((entry) => entry.device),
    loginEvents: events.rows[0].count,
  };
}

async function pendingInfo(username) {
  const info = await dbUserInfo(username);
  const codes = await client.query(
    'SELECT count(*)::int AS count FROM email_codes WHERE user_id = (SELECT id FROM users WHERE username = $1)',
    [username],
  );
  return { ...info, emailCodes: codes.rows[0].count };
}

async function compareRegisterParity(nodePort, rustPort, cleanupUsernames) {
  const tag = crypto.randomBytes(3).toString('hex');
  const password = 'ParityStage2!234';
  const headers = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) CoveDesktop/1.0.20' };

  await comparePost('register short password', nodePort, rustPort, '/api/auth/register', {
    username: `rpsh${tag}`,
    password: 'short',
  });
  await comparePost('register bad username', nodePort, rustPort, '/api/auth/register', {
    username: 'bad name',
    password,
  });
  await comparePost('register reserved username', nodePort, rustPort, '/api/auth/register', {
    username: 'hunter',
    password,
  });
  await comparePost('register bad display name', nodePort, rustPort, '/api/auth/register', {
    username: `rpbd${tag}`,
    displayName: 'bad <name>',
    password,
  });

  const nodeUser = `rpn${tag}`;
  const rustUser = `rpr${tag}`;
  cleanupUsernames.push(nodeUser, rustUser);
  const payload = (username) => ({
    username,
    displayName: 'Parity New',
    email: 'ignored@example.test',
    password,
  });
  const [nodeAnswer, rustAnswer] = await Promise.all([
    postJson(nodePort, '/api/auth/register', payload(nodeUser), headers),
    postJson(rustPort, '/api/auth/register', payload(rustUser), headers),
  ]);
  assert.equal(nodeAnswer.status, 201, `Node register failed: ${JSON.stringify(nodeAnswer.body)}`);
  assert.equal(rustAnswer.status, 201, `Rust register failed: ${JSON.stringify(rustAnswer.body)}`);
  assert.equal(rustAnswer.body.user.username, rustUser);
  assert.deepEqual(sortedKeys(rustAnswer.body), ['user']);
  assert.deepEqual(sortedKeys(rustAnswer.body.user), [
    'avatarColor',
    'displayName',
    'email',
    'id',
    'status',
    'tag',
    'username',
  ]);
  assert.deepEqual(sortedKeys(nodeAnswer.body.user), sortedKeys(rustAnswer.body.user));
  for (const answer of [nodeAnswer, rustAnswer]) {
    assert.equal(answer.body.user.displayName, 'Parity New');
    assert.equal(answer.body.user.email, null);
    assert.equal(answer.body.user.status, 'online');
    assert.match(answer.body.user.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.match(answer.body.user.avatarColor, /^#[0-9a-f]{6}$/i);
    assert.match(answer.body.user.tag, /^\d{4}$/);
  }
  assert.deepEqual(cookieShape(rustAnswer), cookieShape(nodeAnswer), 'register cookie shape differs');
  const nodeInfo = await dbUserInfo(nodeUser);
  const rustInfo = await dbUserInfo(rustUser);
  assert.deepEqual(rustInfo, nodeInfo, 'register database state differs');
  assert.equal(nodeInfo.emailVerified, false);
  assert.equal(nodeInfo.hasEmail, false);
  assert.equal(nodeInfo.guilds.length, 1);
  assert.equal(nodeInfo.guilds[0].name, "Parity New's Cove");
  assert.equal(nodeInfo.loginEvents, 1);
  console.log('ok  register without email: Node and Rust state match (status 201)');

  await comparePost('register duplicate username', nodePort, rustPort, '/api/auth/register', {
    username: nodeUser,
    password,
  });
}

async function compareEmailFlows(nodePort, rustPort, cleanupUsernames) {
  const tag = crypto.randomBytes(3).toString('hex');
  const password = 'EmailParity!234';
  const nextPassword = 'EmailParity!567';
  const headers = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) CoveDesktop/1.0.20' };
  const nodeUser = `emn${tag}`;
  const rustUser = `emr${tag}`;
  const nodeEmail = `${nodeUser}@example.test`;
  const rustEmail = `${rustUser}@example.test`;
  cleanupUsernames.push(nodeUser, rustUser);

  const [nodeReg, rustReg] = await Promise.all([
    postJson(nodePort, '/api/auth/register', {
      username: nodeUser,
      displayName: 'Parity Mail',
      email: nodeEmail,
      password,
    }),
    postJson(rustPort, '/api/auth/register', {
      username: rustUser,
      displayName: 'Parity Mail',
      email: rustEmail,
      password,
    }),
  ]);
  for (const [label, answer] of [
    ['Node', nodeReg],
    ['Rust', rustReg],
  ]) {
    assert.equal(answer.status, 201, `${label} email register failed: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(sortedKeys(answer.body), ['debugCode', 'email', 'username', 'verify']);
    assert.equal(answer.body.verify, true);
    assert.match(answer.body.debugCode, /^\d{6}$/);
    assert.equal(headerValue(answer.headers, 'set-cookie'), undefined);
  }
  assert.equal(headerValue(rustReg.headers, 'set-cookie'), headerValue(nodeReg.headers, 'set-cookie'));
  const nodeFirstCode = nodeReg.body.debugCode;
  const rustFirstCode = rustReg.body.debugCode;
  const nodePending = await pendingInfo(nodeUser);
  const rustPending = await pendingInfo(rustUser);
  assert.deepEqual(rustPending, nodePending, 'pending email signup state differs');
  assert.equal(nodePending.emailCodes, 1);
  assert.equal(nodePending.guilds.length, 0);
  assert.equal(nodePending.devices.length, 0);
  console.log('ok  register with email: Node and Rust pending state match (status 201)');

  const nodeWrongCode = nodeFirstCode === '000000' ? '111111' : '000000';
  const rustWrongCode = rustFirstCode === '000000' ? '111111' : '000000';
  const [nodeBadVerify, rustBadVerify] = await Promise.all([
    postJson(nodePort, '/api/auth/verify-email', { username: nodeUser, code: nodeWrongCode }),
    postJson(rustPort, '/api/auth/verify-email', { username: rustUser, code: rustWrongCode }),
  ]);
  assert.equal(nodeBadVerify.status, 400);
  assert.equal(rustBadVerify.status, nodeBadVerify.status);
  assert.deepEqual(rustBadVerify.body, nodeBadVerify.body);

  const [nodeResend, rustResend] = await Promise.all([
    postJson(nodePort, '/api/auth/resend-code', { username: nodeUser }),
    postJson(rustPort, '/api/auth/resend-code', { username: rustUser }),
  ]);
  for (const answer of [nodeResend, rustResend]) {
    assert.equal(answer.status, 200);
    assert.deepEqual(sortedKeys(answer.body), ['debugCode', 'ok']);
    assert.equal(answer.body.ok, true);
    assert.match(answer.body.debugCode, /^\d{6}$/);
  }
  await comparePost('resend unknown username', nodePort, rustPort, '/api/auth/resend-code', {
    username: `nobody_${tag}`,
  });

  const [nodeVerify, rustVerify] = await Promise.all([
    postJson(nodePort, '/api/auth/verify-email', {
      username: nodeUser,
      code: `${nodeFirstCode.slice(0, 3)} ${nodeFirstCode.slice(3)}`,
    }),
    postJson(rustPort, '/api/auth/verify-email', {
      username: rustUser,
      code: `${rustFirstCode.slice(0, 3)} ${rustFirstCode.slice(3)}`,
    }),
  ]);
  for (const [label, answer] of [
    ['Node', nodeVerify],
    ['Rust', rustVerify],
  ]) {
    assert.equal(answer.status, 200, `${label} verify failed: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(sortedKeys(answer.body), ['user']);
    assert.equal(answer.body.user.displayName, 'Parity Mail');
    assert.equal(answer.body.user.emailVerified, true);
    assert.equal(answer.body.user.plan, 'free');
    assert.equal(answer.body.user.isBot, false);
    assert.equal(answer.body.user.status, 'online');
  }
  assert.equal(nodeVerify.body.user.email, nodeEmail);
  assert.equal(rustVerify.body.user.email, rustEmail);
  assert.deepEqual(rustVerify.body.user && stableUser(rustVerify.body.user), stableUser(nodeVerify.body.user));
  assert.deepEqual(cookieShape(rustVerify), cookieShape(nodeVerify), 'verify-email cookie differs');
  const nodeCookie = splitCookie(headerValue(nodeVerify.headers, 'set-cookie'));
  const rustCookie = splitCookie(headerValue(rustVerify.headers, 'set-cookie'));
  const [nodeMe, rustMe] = await Promise.all([
    requestJson(nodePort, '/api/me', { cookie: `cove_session=${nodeCookie.value}` }),
    requestJson(rustPort, '/api/me', { cookie: `cove_session=${rustCookie.value}` }),
  ]);
  assert.equal(nodeMe.status, 200);
  assert.equal(rustMe.status, nodeMe.status);
  assert.equal(rustMe.body.user.username, rustUser);
  assert.deepEqual(stableUser(rustMe.body.user), stableUser(nodeMe.body.user), '/api/me after verify differs');
  const nodeVerifiedInfo = await dbUserInfo(nodeUser);
  const rustVerifiedInfo = await dbUserInfo(rustUser);
  assert.deepEqual(rustVerifiedInfo, nodeVerifiedInfo, 'verified email database state differs');
  assert.equal(nodeVerifiedInfo.emailVerified, true);
  assert.equal(nodeVerifiedInfo.guilds.length, 1);
  assert.equal(nodeVerifiedInfo.guilds[0].name, "Parity Mail's Cove");
  assert.equal(nodeVerifiedInfo.guilds[0].welcomeSet, true);
  assert.deepEqual(nodeVerifiedInfo.guilds[0].inviteLengths, [16]);
  assert.equal(nodeVerifiedInfo.loginEvents, 1);
  console.log('ok  verify email with old code after resend: Node and Rust match (status 200)');

  // Seed one recovery code for each account so the email reset can clear it.
  for (const username of [nodeUser, rustUser]) {
    await client.query(
      `INSERT INTO account_recovery_codes (user_id, code_hash, created_at)
       SELECT id, $2, $3 FROM users WHERE username = $1`,
      [username, crypto.createHash('sha256').update('DUMMYCODE').digest('hex'), Date.now()],
    );
  }

  await comparePost('forgot-password unknown account', nodePort, rustPort, '/api/auth/forgot-password', {
    identifier: `nobody_${tag}`,
  });
  const [nodeForgot, rustForgot] = await Promise.all([
    postJson(nodePort, '/api/auth/forgot-password', { identifier: nodeEmail }),
    postJson(rustPort, '/api/auth/forgot-password', { identifier: rustEmail }),
  ]);
  for (const answer of [nodeForgot, rustForgot]) {
    assert.equal(answer.status, 200);
    assert.deepEqual(sortedKeys(answer.body), ['debugCode', 'message', 'ok']);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.message, 'If that account has a verified email, a reset code is on its way.');
    assert.match(answer.body.debugCode, /^\d{6}$/);
  }
  const nodeResetCode = nodeForgot.body.debugCode;
  const rustResetCode = rustForgot.body.debugCode;
  console.log('ok  forgot password: Node and Rust answer match (status 200)');

  const nodeWrongReset = nodeResetCode === '000000' ? '111111' : '000000';
  const rustWrongReset = rustResetCode === '000000' ? '111111' : '000000';
  const [nodeWrong, rustWrong] = await Promise.all([
    postJson(nodePort, '/api/auth/reset-password', {
      identifier: nodeEmail,
      code: nodeWrongReset,
      password: nextPassword,
    }),
    postJson(rustPort, '/api/auth/reset-password', {
      identifier: rustEmail,
      code: rustWrongReset,
      password: nextPassword,
    }),
  ]);
  assert.equal(nodeWrong.status, 400);
  assert.equal(rustWrong.status, nodeWrong.status);
  assert.deepEqual(rustWrong.body, nodeWrong.body);

  const [nodeReset, rustReset] = await Promise.all([
    postJson(nodePort, '/api/auth/reset-password', {
      identifier: nodeEmail,
      code: nodeResetCode,
      password: nextPassword,
    }),
    postJson(rustPort, '/api/auth/reset-password', {
      identifier: rustEmail,
      code: rustResetCode,
      password: nextPassword,
    }),
  ]);
  for (const answer of [nodeReset, rustReset]) {
    assert.equal(answer.status, 200, `reset failed: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(answer.body, {
      ok: true,
      message: 'Your password is changed. Sign in with the new one.',
    });
  }
  for (const username of [nodeUser, rustUser]) {
    const counts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM sessions WHERE user_id = u.id) AS sessions,
         (SELECT count(*)::int FROM password_resets WHERE user_id = u.id) AS resets,
         (SELECT count(*)::int FROM account_recovery_codes WHERE user_id = u.id) AS recovery
       FROM users u WHERE u.username = $1`,
      [username],
    );
    assert.deepEqual(counts.rows[0], { sessions: 0, resets: 0, recovery: 0 });
  }
  const [nodeNewLogin, rustNewLogin] = await Promise.all([
    postJson(
      nodePort,
      '/api/auth/login',
      { username: nodeUser, password: nextPassword },
      headers,
    ),
    postJson(
      rustPort,
      '/api/auth/login',
      { username: rustUser, password: nextPassword },
      headers,
    ),
  ]);
  assert.equal(nodeNewLogin.status, 200, `Node login after reset failed: ${JSON.stringify(nodeNewLogin.body)}`);
  assert.equal(rustNewLogin.status, nodeNewLogin.status);
  assert.deepEqual(stableUser(rustNewLogin.body.user), stableUser(nodeNewLogin.body.user));
  assert.deepEqual(cookieShape(rustNewLogin), cookieShape(nodeNewLogin));
  const [nodeOldLogin, rustOldLogin] = await Promise.all([
    postJson(nodePort, '/api/auth/login', { username: nodeUser, password }, headers),
    postJson(rustPort, '/api/auth/login', { username: rustUser, password }, headers),
  ]);
  assert.equal(nodeOldLogin.status, 401);
  assert.equal(rustOldLogin.status, nodeOldLogin.status);
  assert.deepEqual(rustOldLogin.body, nodeOldLogin.body);
  console.log('ok  reset password: Node and Rust sessions, login and cleared codes match (status 200)');
}

function recoveryHash(code) {
  const cleaned = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(cleaned).digest('hex');
}

async function compareRecoveryFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const tag = crypto.randomBytes(3).toString('hex');
  const password = 'RecoveryOld!234';
  const nextPassword = 'RecoveryNew!567';
  const nodeUser = `rvn${tag}`;
  const rustUser = `rvr${tag}`;
  const nodeCode = 'ABCD-EFGH-IJKL';
  const rustCode = 'MNOP-QRST-UVWX';
  const prepared = crypto.createHash('sha256').update(password, 'utf8').digest('base64');
  const hash = `sha256$${bcrypt.hashSync(prepared, 4)}`;
  cleanupUsernames.push(nodeUser, rustUser);
  for (const [username, code, label] of [
    [nodeUser, nodeCode, 'node'],
    [rustUser, rustCode, 'rust'],
  ]) {
    const id = `rust-recovery-${label}-${stamp}`;
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, totp_enabled, totp_secret)
       VALUES ($1, $2, 'Parity Recovery', $3, '#334455', '1357', 'online', $4, $5, TRUE, TRUE, $6)`,
      [id, username, hash, Date.now(), `${username}@example.test`, 'JBSWY3DPEHPK3PXP'],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'parity', 0)`,
      [`recovery-session-${label}-${stamp}`, id, Date.now()],
    );
    await client.query(
      'INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)',
      [id, recoveryHash(code), Date.now()],
    );
  }

  await comparePost('recovery unknown account', nodePort, rustPort, '/api/auth/recovery', {
    identifier: `rv_nobody_${tag}`,
    code: nodeCode,
    password: nextPassword,
  });

  const [nodeWrong, rustWrong] = await Promise.all([
    postJson(nodePort, '/api/auth/recovery', {
      identifier: nodeUser,
      code: 'ZZZZ-ZZZZ-ZZZZ',
      password: nextPassword,
    }),
    postJson(rustPort, '/api/auth/recovery', {
      identifier: rustUser,
      code: 'ZZZZ-ZZZZ-ZZZZ',
      password: nextPassword,
    }),
  ]);
  assert.equal(nodeWrong.status, 400);
  assert.equal(rustWrong.status, nodeWrong.status);
  assert.deepEqual(rustWrong.body, nodeWrong.body);

  const [nodeGood, rustGood] = await Promise.all([
    postJson(nodePort, '/api/auth/recovery', {
      identifier: nodeUser,
      code: nodeCode.toLowerCase().replaceAll('-', ' '),
      password: nextPassword,
    }),
    postJson(rustPort, '/api/auth/recovery', {
      identifier: rustUser,
      code: rustCode.toLowerCase().replaceAll('-', ' '),
      password: nextPassword,
    }),
  ]);
  for (const answer of [nodeGood, rustGood]) {
    assert.equal(answer.status, 200, `recovery failed: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(answer.body, {
      ok: true,
      message: 'Your password is changed. Sign in with the new one.',
      twoFactorRequired: true,
    });
  }
  for (const username of [nodeUser, rustUser]) {
    const counts = await client.query(
      `SELECT
         u.totp_enabled,
         (SELECT count(*)::int FROM sessions WHERE user_id = u.id) AS sessions,
         (SELECT count(*)::int FROM account_recovery_codes WHERE user_id = u.id) AS recovery,
         (SELECT count(*)::int FROM password_resets WHERE user_id = u.id) AS resets
       FROM users u WHERE u.username = $1`,
      [username],
    );
    assert.deepEqual(counts.rows[0], {
      totp_enabled: true,
      sessions: 0,
      recovery: 0,
      resets: 0,
    });
  }
  const [nodeLogin, rustLogin] = await Promise.all([
    postJson(nodePort, '/api/auth/login', { username: nodeUser, password: nextPassword }),
    postJson(rustPort, '/api/auth/login', { username: rustUser, password: nextPassword }),
  ]);
  for (const answer of [nodeLogin, rustLogin]) {
    assert.equal(answer.status, 200);
    assert.equal(answer.body.twoFactor, true);
    assert.ok(answer.body.challenge);
    assert.equal(headerValue(answer.headers, 'set-cookie'), undefined);
  }
  const [nodeReuse, rustReuse] = await Promise.all([
    postJson(nodePort, '/api/auth/recovery', {
      identifier: nodeUser,
      code: nodeCode,
      password: nextPassword,
    }),
    postJson(rustPort, '/api/auth/recovery', {
      identifier: rustUser,
      code: rustCode,
      password: nextPassword,
    }),
  ]);
  assert.equal(nodeReuse.status, 400);
  assert.equal(rustReuse.status, nodeReuse.status);
  assert.deepEqual(rustReuse.body, nodeReuse.body);
  console.log('ok  recovery code sign-in: Node and Rust match and keep 2FA on (status 200)');
}

const stamp = `${Date.now().toString(36)}_${process.pid}`;
const stageOperator = 'hunter';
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
function passwordMatches(plain, hash) {
  if (!String(hash).startsWith('sha256$')) return false;
  const prepared = crypto.createHash('sha256').update(plain, 'utf8').digest('base64');
  return bcrypt.compareSync(prepared, String(hash).slice('sha256$'.length));
}

async function compareSettingsFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const tag = crypto.randomBytes(3).toString('hex');
  const password = 'ParityStage3!234';
  const nextPassword = 'ParityStage3!567';
  const secret = 'JBSWY3DPEHPK3PXP';
  const prepared = crypto.createHash('sha256').update(password, 'utf8').digest('base64');
  const passwordHash = `sha256$${bcrypt.hashSync(prepared, 4)}`;

  async function seed(label, prefix, options = {}) {
    const suffix = crypto.randomBytes(3).toString('hex');
    const username = `st${prefix}${tag}${suffix}`;
    const id = `rust-settings-${label}-${stamp}-${suffix}`;
    const email = options.email === undefined ? `${username}@example.test` : options.email;
    const token = `settings-token-${label}-${stamp}-${suffix}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, totp_enabled, totp_secret, recovery_codes)
       VALUES ($1, $2, 'Parity Settings', $3, '#334455', '1357', 'online', $4, $5, $6, $7, $8, $9)`,
      [
        id,
        username,
        passwordHash,
        Date.now(),
        email,
        Boolean(options.verified),
        Boolean(options.totpEnabled),
        options.totpEnabled ? secret : null,
        options.recoveryCodes ? JSON.stringify(options.recoveryCodes.map(recoveryHash)) : null,
      ],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Parity browser', $4)`,
      [token, id, Date.now(), Date.now() + 60_000],
    );
    if (options.extraSession) {
      await client.query(
        `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
         VALUES ($1, $2, $3, 'Parity phone', $4)`,
        [`${token}-extra`, id, Date.now() - 1000, Date.now() - 1000],
      );
    }
    if (options.loginEvent) {
      await client.query(
        'INSERT INTO login_events (id, user_id, device, created_at) VALUES ($1, $2, $3, $4)',
        [`settings-login-${label}-${stamp}-${suffix}`, id, 'Parity browser', Date.now() - 5000],
      );
    }
    return { id, username, email, token, cookie: `cove_session=${token}` };
  }

  async function both(label, nodeCall, rustCall) {
    const [nodeAnswer, rustAnswer] = await Promise.all([nodeCall, rustCall]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
    );
    assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust JSON differs from Node`);
    console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
    return { node: nodeAnswer, rust: rustAnswer };
  }

  // Signed-out requests for the new routes.
  await comparePost('settings setup signed out', nodePort, rustPort, '/api/2fa/setup', {
    password,
  });
  await compare('settings recovery codes signed out', nodePort, rustPort, '/api/me/recovery-codes', {});
  await compare('settings sessions signed out', nodePort, rustPort, '/api/account/sessions', {});
  await compare('settings limits signed out', nodePort, rustPort, '/api/limits', {});

  const shared = await seed('shared', 's', { email: 'shared@example.test', verified: true });
  const taken = await seed('taken', 't', { email: 'taken-settings@example.test', verified: true });
  const loginEventAt = Date.now() - 5000;
  await client.query(
    `INSERT INTO login_events (id, user_id, device, created_at) VALUES ($1, $2, 'Parity phone', $3)`,
    [`settings-login-shared-${stamp}-${tag}`, shared.id, loginEventAt],
  );
  await client.query(
    `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
     VALUES ($1, $2, $3, 'Parity phone', $4)`,
    [`${shared.token}-other`, shared.id, Date.now() - 1000, Date.now() - 1000],
  );
  await client.query(
    `INSERT INTO reports (id, reporter_id, reason, created_at) VALUES ($1, $2, 'parity', $3)`,
    [`settings-report-${stamp}-${tag}`, shared.id, Date.now()],
  );
  await client.query(
    `INSERT INTO media (id, owner_id, kind, mime, size, created_at) VALUES ($1, $2, 'image', 'image/png', 10, $3)`,
    [`settings-media-${stamp}-${tag}`, shared.id, Date.now()],
  );
  await client.query(
    `INSERT INTO contact_messages (id, user_id, topic, message, created_at)
     VALUES ($1, $2, 'help', 'Parity', $3)`,
    [`settings-contact-${stamp}-${tag}`, shared.id, Date.now()],
  );
  const sharedHeaders = { cookie: shared.cookie };

  await comparePost('settings setup wrong password', nodePort, rustPort, '/api/2fa/setup', { password: 'wrong' }, undefined, sharedHeaders);
  await comparePost('settings enable without setup', nodePort, rustPort, '/api/2fa/enable', { code: '000000' }, undefined, sharedHeaders);
  await comparePost('settings disable wrong password', nodePort, rustPort, '/api/2fa/disable', { password: 'wrong', code: '000000' }, undefined, sharedHeaders);
  await comparePost('settings email wrong password', nodePort, rustPort, '/api/me/email', { password: 'wrong', email: 'next@example.test' }, undefined, sharedHeaders);
  await comparePost('settings email invalid address', nodePort, rustPort, '/api/me/email', { password, email: 'bad address' }, undefined, sharedHeaders);
  await comparePost('settings email same address', nodePort, rustPort, '/api/me/email', { password, email: 'SHARED@example.test' }, undefined, sharedHeaders);
  await comparePost('settings email taken address', nodePort, rustPort, '/api/me/email', { password, email: taken.email }, undefined, sharedHeaders);
  await comparePost('settings email resend without pending', nodePort, rustPort, '/api/me/email/resend', {}, undefined, sharedHeaders);
  await comparePost('settings email verify bad code shape', nodePort, rustPort, '/api/me/email/verify', { code: 'abc' }, undefined, sharedHeaders);
  await comparePost('settings email verify without pending', nodePort, rustPort, '/api/me/email/verify', { code: '123456' }, undefined, sharedHeaders);
  await both(
    'settings clear pending email',
    requestApi(nodePort, '/api/me/email', { method: 'DELETE', headers: sharedHeaders }),
    requestApi(rustPort, '/api/me/email', { method: 'DELETE', headers: sharedHeaders }),
  );
  await comparePost('settings password wrong current', nodePort, rustPort, '/api/me/password', { currentPassword: 'wrong', newPassword: nextPassword }, undefined, sharedHeaders);
  await comparePost('settings password short new', nodePort, rustPort, '/api/me/password', { currentPassword: password, newPassword: 'short' }, undefined, sharedHeaders);
  await comparePost('settings password long new', nodePort, rustPort, '/api/me/password', { currentPassword: password, newPassword: 'a'.repeat(201) }, undefined, sharedHeaders);
  await comparePost('settings password reused', nodePort, rustPort, '/api/me/password', { currentPassword: password, newPassword: password }, undefined, sharedHeaders);
  await comparePost('settings recovery codes wrong password', nodePort, rustPort, '/api/me/recovery-codes', { password: 'wrong', code: '000000' }, undefined, sharedHeaders);
  await compare('settings recovery codes status', nodePort, rustPort, '/api/me/recovery-codes', sharedHeaders);
  await compare('settings sessions list', nodePort, rustPort, '/api/account/sessions', sharedHeaders);
  await compare('settings limits', nodePort, rustPort, '/api/limits', sharedHeaders);

  const sharedTwofa = await seed('shared2fa', 'u', { verified: true, totpEnabled: true });
  const twofaHeaders = { cookie: sharedTwofa.cookie };
  const wrongCode = codeFor(secret) === '000000' ? '111111' : '000000';
  await comparePost('settings email needs authenticator', nodePort, rustPort, '/api/me/email', { password, email: 'twofa-next@example.test' }, undefined, twofaHeaders);
  await comparePost('settings email wrong authenticator', nodePort, rustPort, '/api/me/email', { password, email: 'twofa-next@example.test', code: wrongCode }, undefined, twofaHeaders);
  await comparePost('settings password needs authenticator', nodePort, rustPort, '/api/me/password', { currentPassword: password, newPassword: nextPassword }, undefined, twofaHeaders);
  await comparePost('settings password wrong authenticator', nodePort, rustPort, '/api/me/password', { currentPassword: password, newPassword: nextPassword, code: wrongCode }, undefined, twofaHeaders);
  await comparePost('settings recovery codes need authenticator', nodePort, rustPort, '/api/me/recovery-codes', { password }, undefined, twofaHeaders);
  await comparePost('settings recovery codes wrong authenticator', nodePort, rustPort, '/api/me/recovery-codes', { password, code: wrongCode }, undefined, twofaHeaders);

  // Successful two-factor setup, enable, disable, and onboarding fields.
  const nodeTwofa = await seed('ntfa', 'n');
  const rustTwofa = await seed('rtfa', 'r');
  const nodeSetup = await postJson(nodePort, '/api/2fa/setup', { password }, { cookie: nodeTwofa.cookie });
  const rustSetup = await postJson(rustPort, '/api/2fa/setup', { password }, { cookie: rustTwofa.cookie });
  assert.equal(nodeSetup.status, 200, `Node 2FA setup failed: ${JSON.stringify(nodeSetup.body)}`);
  assert.equal(rustSetup.status, 200, `Rust 2FA setup failed: ${JSON.stringify(rustSetup.body)}`);
  for (const [label, setup, user] of [
    ['Node', nodeSetup, nodeTwofa],
    ['Rust', rustSetup, rustTwofa],
  ]) {
    assert.deepEqual(sortedKeys(setup.body), ['otpauthUrl', 'recoveryCodes', 'secret']);
    assert.match(setup.body.secret, /^[A-Z2-7]{32}$/);
    assert.equal(
      setup.body.otpauthUrl,
      `otpauth://totp/Cove%3A${user.username}?secret=${setup.body.secret}&issuer=Cove&algorithm=SHA1&digits=6&period=30`,
    );
    assert.equal(setup.body.recoveryCodes.length, 8);
    for (const code of setup.body.recoveryCodes) assert.match(code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    const row = await client.query(
      'SELECT totp_secret, totp_enabled, recovery_codes FROM users WHERE id = $1',
      [user.id],
    );
    assert.equal(row.rows[0].totp_secret, setup.body.secret);
    assert.equal(row.rows[0].totp_enabled, false);
    assert.deepEqual(
      JSON.parse(row.rows[0].recovery_codes),
      setup.body.recoveryCodes.map(recoveryHash),
    );
    console.log(`ok  ${label} 2FA setup shape and database state`);
  }
  await both(
    'settings 2FA enable',
    postJson(nodePort, '/api/2fa/enable', { code: codeFor(nodeSetup.body.secret) }, { cookie: nodeTwofa.cookie }),
    postJson(rustPort, '/api/2fa/enable', { code: codeFor(rustSetup.body.secret) }, { cookie: rustTwofa.cookie }),
  );
  for (const user of [nodeTwofa, rustTwofa]) {
    const row = await client.query('SELECT totp_enabled FROM users WHERE id = $1', [user.id]);
    assert.equal(row.rows[0].totp_enabled, true);
  }
  // The enable code is single-use, so disable uses the next time step (still
  // inside the accepted +1 step window).
  await both(
    'settings 2FA disable',
    postJson(nodePort, '/api/2fa/disable', { password, code: codeFor(nodeSetup.body.secret, Date.now() + 30_000) }, { cookie: nodeTwofa.cookie }),
    postJson(rustPort, '/api/2fa/disable', { password, code: codeFor(rustSetup.body.secret, Date.now() + 30_000) }, { cookie: rustTwofa.cookie }),
  );
  for (const user of [nodeTwofa, rustTwofa]) {
    const row = await client.query(
      'SELECT totp_enabled, totp_secret, recovery_codes FROM users WHERE id = $1',
      [user.id],
    );
    assert.equal(row.rows[0].totp_enabled, false);
    assert.equal(row.rows[0].totp_secret, null);
    assert.equal(row.rows[0].recovery_codes, null);
  }
  await both(
    'settings onboarding dismiss',
    postJson(nodePort, '/api/me/onboarding/dismiss', {}, { cookie: nodeTwofa.cookie }),
    postJson(rustPort, '/api/me/onboarding/dismiss', {}, { cookie: rustTwofa.cookie }),
  );
  for (const [label, user] of [
    ['Node', nodeTwofa],
    ['Rust', rustTwofa],
  ]) {
    const row = await client.query('SELECT onboarding_dismissed_at FROM users WHERE id = $1', [user.id]);
    assert.notEqual(row.rows[0].onboarding_dismissed_at, null, `${label} onboarding timestamp stored`);
  }
  const [nodeInvite, rustInvite] = await Promise.all([
    postJson(nodePort, '/api/invites/shared', {}, { cookie: nodeTwofa.cookie }),
    postJson(rustPort, '/api/invites/shared', {}, { cookie: rustTwofa.cookie }),
  ]);
  assert.equal(nodeInvite.status, 200);
  assert.equal(rustInvite.status, nodeInvite.status);
  assert.equal(nodeInvite.body.ok, true);
  assert.equal(rustInvite.body.ok, true);
  assert.equal(typeof rustInvite.body.at, 'number');
  for (const [label, user, answer] of [
    ['Node', nodeTwofa, nodeInvite],
    ['Rust', rustTwofa, rustInvite],
  ]) {
    const row = await client.query('SELECT invite_shared_at FROM users WHERE id = $1', [user.id]);
    assert.equal(Number(row.rows[0].invite_shared_at), answer.body.at, `${label} invite_shared_at stored`);
  }
  console.log('ok  settings invite shared shape and database state');

  // Device session revocation through each runtime.
  const sessionHash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
  const nodeSessions = await seed('nses', 'n', { extraSession: true });
  const rustSessions = await seed('rses', 'r', { extraSession: true });
  await both(
    'settings revoke current session refused',
    requestApi(nodePort, `/api/account/sessions/${sessionHash(nodeSessions.token)}`, {
      method: 'DELETE',
      headers: { cookie: nodeSessions.cookie },
    }),
    requestApi(rustPort, `/api/account/sessions/${sessionHash(rustSessions.token)}`, {
      method: 'DELETE',
      headers: { cookie: rustSessions.cookie },
    }),
  );
  await both(
    'settings revoke one session',
    requestApi(nodePort, `/api/account/sessions/${sessionHash(`${nodeSessions.token}-extra`)}`, {
      method: 'DELETE',
      headers: { cookie: nodeSessions.cookie },
    }),
    requestApi(rustPort, `/api/account/sessions/${sessionHash(`${rustSessions.token}-extra`)}`, {
      method: 'DELETE',
      headers: { cookie: rustSessions.cookie },
    }),
  );
  for (const [label, user] of [
    ['Node', nodeSessions],
    ['Rust', rustSessions],
  ]) {
    const rows = await client.query('SELECT token FROM sessions WHERE user_id = $1', [user.id]);
    assert.deepEqual(rows.rows.map((entry) => entry.token), [user.token], `${label} one session revoked`);
  }
  const nodeSessionsAll = await seed('nsa', 'n', { extraSession: true });
  const rustSessionsAll = await seed('rsa', 'r', { extraSession: true });
  await both(
    'settings revoke other sessions',
    requestApi(nodePort, '/api/account/sessions', { method: 'DELETE', headers: { cookie: nodeSessionsAll.cookie } }),
    requestApi(rustPort, '/api/account/sessions', { method: 'DELETE', headers: { cookie: rustSessionsAll.cookie } }),
  );
  for (const [label, user] of [
    ['Node', nodeSessionsAll],
    ['Rust', rustSessionsAll],
  ]) {
    const rows = await client.query('SELECT token FROM sessions WHERE user_id = $1', [user.id]);
    assert.deepEqual(rows.rows.map((entry) => entry.token), [user.token], `${label} other sessions revoked`);
  }

  // Successful recovery-code replacement.
  const nodeRecovery = await seed('nrec', 'n');
  const rustRecovery = await seed('rrec', 'r');
  for (const user of [nodeRecovery, rustRecovery]) {
    await client.query(
      'INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)',
      [user.id, recoveryHash('OLD-CODE-AAAA'), Date.now() - 5000],
    );
  }
  const [nodeRecoveryPost, rustRecoveryPost] = await Promise.all([
    postJson(nodePort, '/api/me/recovery-codes', { password }, { cookie: nodeRecovery.cookie }),
    postJson(rustPort, '/api/me/recovery-codes', { password }, { cookie: rustRecovery.cookie }),
  ]);
  for (const [label, answer, user] of [
    ['Node', nodeRecoveryPost, nodeRecovery],
    ['Rust', rustRecoveryPost, rustRecovery],
  ]) {
    assert.equal(answer.status, 200, `${label} recovery codes failed: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(sortedKeys(answer.body), ['codes', 'createdAt']);
    assert.equal(answer.body.codes.length, 8);
    assert.equal(new Set(answer.body.codes).size, 8);
    for (const code of answer.body.codes) assert.match(code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    const rows = await client.query(
      'SELECT code_hash, created_at FROM account_recovery_codes WHERE user_id = $1',
      [user.id],
    );
    assert.equal(rows.rowCount, 8);
    const stored = rows.rows.map((row) => row.code_hash).sort();
    assert.deepEqual(stored, answer.body.codes.map(recoveryHash).sort());
    assert.ok(rows.rows.every((row) => Number(row.created_at) === answer.body.createdAt));
    const status = await requestJson(
      label === 'Node' ? nodePort : rustPort,
      '/api/me/recovery-codes',
      { cookie: user.cookie },
    );
    assert.deepEqual(status.body, { count: 8, createdAt: answer.body.createdAt });
    console.log(`ok  ${label} recovery codes replace set shape and database state`);
  }

  // Successful password change keeps this session and clears other auth rows.
  const nodePassword = await seed('npw', 'n', { verified: true, extraSession: true });
  const rustPassword = await seed('rpw', 'r', { verified: true, extraSession: true });
  for (const [label, user] of [
    ['Node', nodePassword],
    ['Rust', rustPassword],
  ]) {
    await client.query(
      'INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)',
      [`settings-challenge-${label}-${stamp}-${tag}`, user.id, Date.now() + 60_000],
    );
    await client.query(
      'INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, 0, $4)',
      [user.id, 'reset', Date.now() + 60_000, Date.now()],
    );
    await client.query(
      'INSERT INTO account_recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)',
      [user.id, recoveryHash('KEEP-CODE-AAAA'), Date.now()],
    );
  }
  await both(
    'settings password change',
    postJson(nodePort, '/api/me/password', { currentPassword: password, newPassword: nextPassword }, { cookie: nodePassword.cookie }),
    postJson(rustPort, '/api/me/password', { currentPassword: password, newPassword: nextPassword }, { cookie: rustPassword.cookie }),
  );
  for (const [label, user] of [
    ['Node', nodePassword],
    ['Rust', rustPassword],
  ]) {
    const row = await client.query(
      'SELECT password_hash FROM users WHERE id = $1',
      [user.id],
    );
    assert.ok(row.rows[0].password_hash.startsWith('sha256$'));
    assert.equal(passwordMatches(nextPassword, row.rows[0].password_hash), true);
    assert.equal(passwordMatches(password, row.rows[0].password_hash), false);
    const sessions = await client.query('SELECT token FROM sessions WHERE user_id = $1', [user.id]);
    assert.deepEqual(sessions.rows.map((entry) => entry.token), [user.token]);
    const challenges = await client.query('SELECT count(*)::int AS count FROM login_challenges WHERE user_id = $1', [user.id]);
    assert.equal(challenges.rows[0].count, 0);
    const resets = await client.query('SELECT count(*)::int AS count FROM password_resets WHERE user_id = $1', [user.id]);
    assert.equal(resets.rows[0].count, 0);
    const codes = await client.query('SELECT count(*)::int AS count FROM account_recovery_codes WHERE user_id = $1', [user.id]);
    assert.equal(codes.rows[0].count, 1);
    const me = await requestJson(label === 'Node' ? nodePort : rustPort, '/api/me', { cookie: user.cookie });
    assert.equal(me.status, 200);
    console.log(`ok  ${label} password change database and session state`);
  }

  // Successful email change with resend and verify.
  const nodeEmail = await seed('nemail', 'n', { verified: true });
  const rustEmail = await seed('remail', 'r', { verified: true });
  const nodeTarget = `settings-new-node-${tag}@example.test`;
  const rustTarget = `settings-new-rust-${tag}@example.test`;
  const nodeChange = await postJson(nodePort, '/api/me/email', { password, email: nodeTarget }, { cookie: nodeEmail.cookie });
  const rustChange = await postJson(rustPort, '/api/me/email', { password, email: rustTarget }, { cookie: rustEmail.cookie });
  assert.equal(nodeChange.status, 200, `Node email change failed: ${JSON.stringify(nodeChange.body)}`);
  assert.equal(rustChange.status, 200, `Rust email change failed: ${JSON.stringify(rustChange.body)}`);
  for (const [label, answer, target] of [
    ['Node', nodeChange, nodeTarget],
    ['Rust', rustChange, rustTarget],
  ]) {
    assert.deepEqual(sortedKeys(answer.body), ['debugCode', 'ok', 'pendingEmail']);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.pendingEmail, target);
    assert.match(answer.body.debugCode, /^\d{6}$/);
    console.log(`ok  ${label} email change pending shape`);
  }
  const nodeResend = await postJson(nodePort, '/api/me/email/resend', {}, { cookie: nodeEmail.cookie });
  const rustResend = await postJson(rustPort, '/api/me/email/resend', {}, { cookie: rustEmail.cookie });
  for (const [label, answer, target] of [
    ['Node', nodeResend, nodeTarget],
    ['Rust', rustResend, rustTarget],
  ]) {
    assert.equal(answer.status, 200);
    assert.deepEqual(sortedKeys(answer.body), ['debugCode', 'ok', 'pendingEmail']);
    assert.equal(answer.body.pendingEmail, target);
    assert.match(answer.body.debugCode, /^\d{6}$/);
  }
  for (const user of [nodeEmail, rustEmail]) {
    await client.query(
      'INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, 0, $4)',
      [user.id, 'reset', Date.now() + 60_000, Date.now()],
    );
  }
  const [nodeVerify, rustVerify] = await Promise.all([
    postJson(nodePort, '/api/me/email/verify', { code: nodeResend.body.debugCode }, { cookie: nodeEmail.cookie }),
    postJson(rustPort, '/api/me/email/verify', { code: rustResend.body.debugCode }, { cookie: rustEmail.cookie }),
  ]);
  assert.equal(nodeVerify.status, 200, `Node email verify failed: ${JSON.stringify(nodeVerify.body)}`);
  assert.equal(rustVerify.status, 200, `Rust email verify failed: ${JSON.stringify(rustVerify.body)}`);
  assert.deepEqual(sortedKeys(rustVerify.body), ['user']);
  assert.deepEqual(sortedKeys(rustVerify.body.user), sortedKeys(nodeVerify.body.user));
  for (const [label, answer, target] of [
    ['Node', nodeVerify, nodeTarget],
    ['Rust', rustVerify, rustTarget],
  ]) {
    assert.equal(answer.body.user.email, target);
    assert.equal(answer.body.user.emailVerified, true);
    assert.equal(answer.body.user.pendingEmail, null);
  }
  assert.deepEqual(stableUser(rustVerify.body.user), stableUser(nodeVerify.body.user));
  for (const [label, user, target] of [
    ['Node', nodeEmail, nodeTarget],
    ['Rust', rustEmail, rustTarget],
  ]) {
    const row = await client.query('SELECT email, email_verified, pending_email FROM users WHERE id = $1', [user.id]);
    assert.equal(row.rows[0].email, target);
    assert.equal(row.rows[0].email_verified, true);
    assert.equal(row.rows[0].pending_email, null);
    const codes = await client.query('SELECT count(*)::int AS count FROM email_codes WHERE user_id = $1', [user.id]);
    assert.equal(codes.rows[0].count, 0);
    const resets = await client.query('SELECT count(*)::int AS count FROM password_resets WHERE user_id = $1', [user.id]);
    assert.equal(resets.rows[0].count, 0);
    console.log(`ok  ${label} email change verify shape and database state`);
  }
}

async function compareProfileFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const tag = crypto.randomBytes(3).toString('hex');
  const request = (port, pathname, method, cookie, payload) =>
    requestApi(port, pathname, {
      method,
      headers: {
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie ? { cookie } : {}),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });

  async function both(label, nodeCall, rustCall) {
    const [nodeAnswer, rustAnswer] = await Promise.all([nodeCall, rustCall]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
    );
    assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust JSON differs from Node`);
    console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
    return { node: nodeAnswer, rust: rustAnswer };
  }

  async function seed(label, prefix) {
    const suffix = crypto.randomBytes(3).toString('hex');
    const username = `pf${prefix}${tag}${suffix}`;
    const id = `rust-profile-${label}-${stamp}-${suffix}`;
    const token = `profile-token-${label}-${stamp}-${suffix}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified)
       VALUES ($1, $2, 'Parity Profile', 'x', '#112233', '4321', 'online', $3, $4, TRUE)`,
      [id, username, Date.now(), `${username}@example.test`],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Parity browser', $4)`,
      [token, id, Date.now(), Date.now() + 60_000],
    );
    return { id, username, token, cookie: `cove_session=${token}` };
  }

  async function seedMedia(ownerId, kind) {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
       VALUES ($1, $2, $3, 'image/png', NULL, NULL, 10, $4)`,
      [id, ownerId, kind, Date.now()],
    );
    return id;
  }

  await both(
    'profile patch signed out',
    request(nodePort, '/api/me', 'PATCH', null, { status: 'dnd' }),
    request(rustPort, '/api/me', 'PATCH', null, { status: 'dnd' }),
  );
  await both(
    'profile appearance signed out',
    request(nodePort, '/api/account/appearance', 'PUT', null, { appearance: {} }),
    request(rustPort, '/api/account/appearance', 'PUT', null, { appearance: {} }),
  );
  await both(
    'profile server layout signed out',
    request(nodePort, '/api/account/server-layout', 'PUT', null, { serverLayout: { items: [] } }),
    request(rustPort, '/api/account/server-layout', 'PUT', null, { serverLayout: { items: [] } }),
  );

  const shared = await seed('shared', 's');
  const other = await seed('other', 'o');
  const sharedCookie = shared.cookie;
  const wrongKind = await seedMedia(shared.id, 'banner');
  const otherAvatar = await seedMedia(other.id, 'avatar');
  for (const [label, payload] of [
    ['profile invalid display name', { displayName: 'a' }],
    ['profile blocked display name', { displayName: 'nazi' }],
    ['profile non-string display name number', { displayName: 42 }],
    ['profile non-string display name short number', { displayName: 1 }],
    ['profile non-string display name object', { displayName: {} }],
    ['profile non-string display name array', { displayName: ['Alice'] }],
    ['profile non-string display name bool', { displayName: true }],
    ['profile non-string display name numbers array', { displayName: [1, 2] }],
    ['profile invalid media id', { avatarMediaId: 'bad' }],
    ['profile not owned media', { avatarMediaId: otherAvatar }],
    ['profile wrong media kind', { avatarMediaId: wrongKind }],
  ]) {
    await both(
      label,
      request(nodePort, '/api/me', 'PATCH', sharedCookie, payload),
      request(rustPort, '/api/me', 'PATCH', sharedCookie, payload),
    );
  }
  for (const [label, payload] of [
    ['profile appearance missing', {}],
    ['profile appearance array', { appearance: [] }],
    ['profile appearance bad string', { appearance: 'bad json' }],
  ]) {
    await both(
      label,
      request(nodePort, '/api/account/appearance', 'PUT', sharedCookie, payload),
      request(rustPort, '/api/account/appearance', 'PUT', sharedCookie, payload),
    );
  }
  for (const [label, payload] of [
    ['profile layout missing', {}],
    ['profile layout null', { serverLayout: null }],
    ['profile layout array', { serverLayout: [] }],
    ['profile layout empty object', { serverLayout: {} }],
    ['profile layout string', { serverLayout: 'text' }],
  ]) {
    await both(
      label,
      request(nodePort, '/api/account/server-layout', 'PUT', sharedCookie, payload),
      request(rustPort, '/api/account/server-layout', 'PUT', sharedCookie, payload),
    );
  }

  const raw = (port, pathname, method, cookie, body, contentType = 'application/json') =>
    requestApi(port, pathname, {
      method,
      headers: {
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body }),
    });
  await both(
    'profile patch no body',
    request(nodePort, '/api/me', 'PATCH', sharedCookie, undefined),
    request(rustPort, '/api/me', 'PATCH', sharedCookie, undefined),
  );
  await both(
    'profile patch array body',
    request(nodePort, '/api/me', 'PATCH', sharedCookie, []),
    request(rustPort, '/api/me', 'PATCH', sharedCookie, []),
  );
  await both(
    'profile patch null display name array',
    request(nodePort, '/api/me', 'PATCH', sharedCookie, { displayName: [null] }),
    request(rustPort, '/api/me', 'PATCH', sharedCookie, { displayName: [null] }),
  );
  for (const [label, pathname, payload] of [
    ['profile patch malformed json', '/api/me', '{'],
    ['profile patch primitive json', '/api/me', '42'],
    ['profile appearance malformed json', '/api/account/appearance', '{'],
    ['profile layout malformed json', '/api/account/server-layout', '{'],
  ]) {
    await both(
      label,
      raw(nodePort, pathname, pathname === '/api/me' ? 'PATCH' : 'PUT', sharedCookie, payload),
      raw(rustPort, pathname, pathname === '/api/me' ? 'PATCH' : 'PUT', sharedCookie, payload),
    );
  }
  await both(
    'profile appearance text plain',
    raw(
      nodePort,
      '/api/account/appearance',
      'PUT',
      sharedCookie,
      '{"appearance":{}}',
      'text/plain',
    ),
    raw(
      rustPort,
      '/api/account/appearance',
      'PUT',
      sharedCookie,
      '{"appearance":{}}',
      'text/plain',
    ),
  );
  await both(
    'profile layout text plain',
    raw(
      nodePort,
      '/api/account/server-layout',
      'PUT',
      sharedCookie,
      '{"serverLayout":{"items":[]}}',
      'text/plain',
    ),
    raw(
      rustPort,
      '/api/account/server-layout',
      'PUT',
      sharedCookie,
      '{"serverLayout":{"items":[]}}',
      'text/plain',
    ),
  );

  const nodeUser = await seed('node', 'n');
  const rustUser = await seed('rust', 'r');
  const media = {};
  for (const [label, user] of [
    ['node', nodeUser],
    ['rust', rustUser],
  ]) {
    media[label] = {
      avatar: await seedMedia(user.id, 'avatar'),
      banner: await seedMedia(user.id, 'banner'),
      backgroundOne: await seedMedia(user.id, 'background'),
      backgroundTwo: await seedMedia(user.id, 'background'),
    };
  }
  const profileBody = (label) => ({
    displayName: '  Parity   Profile  ',
    status: 'dnd',
    accent: '#7c9cff',
    bio: '  Line one\n line two\u0085end  ',
    customStatusText: '  Focus\n mode\u0085end  ',
    customStatusEmoji: ' 🎧 ',
    avatarMediaId: media[label].avatar,
    bannerMediaId: media[label].banner,
    backgroundMediaId: media[label].backgroundOne,
  });
  const stableProfile = (user) => {
    const { id, username, avatarUrl, bannerUrl, backgroundUrl, ...rest } = user;
    return rest;
  };
  const [nodeProfile, rustProfile] = await Promise.all([
    request(nodePort, '/api/me', 'PATCH', nodeUser.cookie, profileBody('node')),
    request(rustPort, '/api/me', 'PATCH', rustUser.cookie, profileBody('rust')),
  ]);
  assert.equal(nodeProfile.status, 200, `Node profile patch failed: ${JSON.stringify(nodeProfile.body)}`);
  assert.equal(rustProfile.status, 200, `Rust profile patch failed: ${JSON.stringify(rustProfile.body)}`);
  assert.deepEqual(sortedKeys(rustProfile.body), ['user']);
  assert.deepEqual(sortedKeys(rustProfile.body.user), sortedKeys(nodeProfile.body.user));
  assert.deepEqual(stableProfile(rustProfile.body.user), stableProfile(nodeProfile.body.user));
  for (const [label, answer, user, ids] of [
    ['Node', nodeProfile, nodeUser, media.node],
    ['Rust', rustProfile, rustUser, media.rust],
  ]) {
    assert.equal(answer.body.user.displayName, 'Parity Profile');
    assert.equal(answer.body.user.status, 'dnd');
    assert.equal(answer.body.user.accent, '#7c9cff');
    assert.equal(answer.body.user.bio, 'Line one line two\u0085end');
    assert.deepEqual(answer.body.user.customStatus, {
      text: 'Focus mode\u0085end',
      emoji: '🎧',
    });
    assert.equal(answer.body.user.avatarUrl, `/api/media/${ids.avatar}`);
    assert.equal(answer.body.user.bannerUrl, `/api/media/${ids.banner}`);
    assert.equal(answer.body.user.backgroundUrl, `/api/media/${ids.backgroundOne}`);
    const row = await client.query(
      `SELECT display_name, status, accent, bio, custom_status_text, custom_status_emoji,
              avatar_media_id, banner_media_id, background_media_id
         FROM users WHERE id = $1`,
      [user.id],
    );
    assert.equal(row.rows[0].display_name, 'Parity Profile');
    assert.equal(row.rows[0].status, 'dnd');
    assert.equal(row.rows[0].accent, '#7c9cff');
    assert.equal(row.rows[0].bio, 'Line one line two\u0085end');
    assert.equal(row.rows[0].custom_status_text, 'Focus mode\u0085end');
    assert.equal(row.rows[0].custom_status_emoji, '🎧');
    assert.equal(row.rows[0].avatar_media_id, ids.avatar);
    assert.equal(row.rows[0].banner_media_id, ids.banner);
    assert.equal(row.rows[0].background_media_id, ids.backgroundOne);
    console.log(`ok  ${label} profile patch shape and database state`);
  }

  const [nodeBackground, rustBackground] = await Promise.all([
    request(nodePort, '/api/me', 'PATCH', nodeUser.cookie, {
      backgroundMediaId: media.node.backgroundTwo,
    }),
    request(rustPort, '/api/me', 'PATCH', rustUser.cookie, {
      backgroundMediaId: media.rust.backgroundTwo,
    }),
  ]);
  assert.equal(nodeBackground.status, 200);
  assert.equal(rustBackground.status, 200);
  assert.deepEqual(
    stableProfile(rustBackground.body.user),
    stableProfile(nodeBackground.body.user),
  );
  for (const [label, user, ids] of [
    ['Node', nodeUser, media.node],
    ['Rust', rustUser, media.rust],
  ]) {
    const oldRow = await client.query('SELECT count(*)::int AS count FROM media WHERE id = $1', [ids.backgroundOne]);
    assert.equal(oldRow.rows[0].count, 0, `${label} old background removed`);
    const bg = await client.query('SELECT background_media_id FROM users WHERE id = $1', [user.id]);
    assert.equal(bg.rows[0].background_media_id, ids.backgroundTwo);
    console.log(`ok  ${label} background replacement removes old row`);
  }
  const [nodeClearAvatar, rustClearAvatar] = await Promise.all([
    request(nodePort, '/api/me', 'PATCH', nodeUser.cookie, { avatarMediaId: null }),
    request(rustPort, '/api/me', 'PATCH', rustUser.cookie, { avatarMediaId: null }),
  ]);
  assert.equal(nodeClearAvatar.status, 200);
  assert.equal(rustClearAvatar.status, 200);
  assert.equal(nodeClearAvatar.body.user.avatarUrl, null);
  assert.equal(rustClearAvatar.body.user.avatarUrl, null);
  assert.deepEqual(
    stableProfile(rustClearAvatar.body.user),
    stableProfile(nodeClearAvatar.body.user),
  );
  console.log('ok  profile clear avatar matches');

  const appearanceBody = {
    appearance: {
      theme: 'ocean',
      icon: 'space',
      customUrl: 'https://Example.COM/Backdrop?x=1',
      dim: 42.4,
    },
  };
  const appearance = await both(
    'profile appearance save',
    request(nodePort, '/api/account/appearance', 'PUT', nodeUser.cookie, appearanceBody),
    request(rustPort, '/api/account/appearance', 'PUT', rustUser.cookie, appearanceBody),
  );
  assert.deepEqual(appearance.rust.body, {
    appearance: {
      theme: 'ocean',
      icon: 'space',
      customUrl: 'https://example.com/Backdrop?x=1',
      dim: 42,
    },
  });
  const nodeAppearance = await client.query('SELECT appearance FROM users WHERE id = $1', [nodeUser.id]);
  const rustAppearance = await client.query('SELECT appearance FROM users WHERE id = $1', [rustUser.id]);
  assert.equal(rustAppearance.rows[0].appearance, nodeAppearance.rows[0].appearance);
  assert.deepEqual(JSON.parse(rustAppearance.rows[0].appearance), appearance.rust.body.appearance);
  await both(
    'profile appearance defaults',
    request(nodePort, '/api/account/appearance', 'PUT', nodeUser.cookie, {
      appearance: { theme: 'nope', customUrl: 'http://bad.test', dim: 'bad' },
    }),
    request(rustPort, '/api/account/appearance', 'PUT', rustUser.cookie, {
      appearance: { theme: 'nope', customUrl: 'http://bad.test', dim: 'bad' },
    }),
  );

  const guilds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  for (const guildId of guilds) {
    await client.query(
      `INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
       VALUES ($1, 'Profile Guild', '#112233', $2, $3)`,
      [guildId, nodeUser.id, Date.now()],
    );
  }
  for (const guildId of [guilds[0], guilds[1], guilds[3]]) {
    for (const user of [nodeUser, rustUser]) {
      await client.query(
        `INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)`,
        [guildId, user.id, Date.now()],
      );
    }
  }
  const folderId = crypto.randomUUID();
  const layoutBody = {
    serverLayout: {
      items: [
        { type: 'guild', id: guilds[0] },
        { type: 'guild', id: guilds[0] },
        { type: 'guild', id: guilds[2] },
        { type: 'guild', id: 'bad' },
        {
          type: 'folder',
          id: folderId,
          name: '  Team\n Folder\u0085X  ',
          color: '#ABCDEF',
          guildIds: [guilds[1], guilds[0], guilds[2]],
        },
        { type: 'folder', id: folderId, name: '', color: 'blue', guildIds: [guilds[3]] },
        { type: 'folder', id: crypto.randomUUID(), name: 'Empty', guildIds: [] },
        null,
        'text',
      ],
    },
  };
  const [nodeLayout, rustLayout] = await Promise.all([
    request(nodePort, '/api/account/server-layout', 'PUT', nodeUser.cookie, layoutBody),
    request(rustPort, '/api/account/server-layout', 'PUT', rustUser.cookie, layoutBody),
  ]);
  assert.equal(nodeLayout.status, 200, `Node layout failed: ${JSON.stringify(nodeLayout.body)}`);
  assert.equal(rustLayout.status, 200, `Rust layout failed: ${JSON.stringify(rustLayout.body)}`);
  for (const [label, answer, user] of [
    ['Node', nodeLayout, nodeUser],
    ['Rust', rustLayout, rustUser],
  ]) {
    const items = answer.body.serverLayout.items;
    assert.equal(items.length, 3);
    assert.deepEqual(items[0], { type: 'guild', id: guilds[0] });
    assert.deepEqual(items[1], {
      type: 'folder',
      id: folderId,
      name: 'Team Folder\u0085X',
      color: '#abcdef',
      guildIds: [guilds[1]],
    });
    assert.equal(items[2].type, 'folder');
    assert.notEqual(items[2].id, folderId);
    assert.match(items[2].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(items[2].name, 'Folder');
    assert.equal(items[2].color, '#5865f2');
    assert.deepEqual(items[2].guildIds, [guilds[3]]);
    const row = await client.query('SELECT server_layout FROM users WHERE id = $1', [user.id]);
    assert.deepEqual(JSON.parse(row.rows[0].server_layout), answer.body.serverLayout);
    console.log(`ok  ${label} server layout shape and database state`);
  }
  assert.deepEqual(nodeLayout.body.serverLayout.items[0], rustLayout.body.serverLayout.items[0]);
  assert.deepEqual(nodeLayout.body.serverLayout.items[1], rustLayout.body.serverLayout.items[1]);
  for (const key of ['type', 'name', 'color', 'guildIds']) {
    assert.deepEqual(rustLayout.body.serverLayout.items[2][key], nodeLayout.body.serverLayout.items[2][key]);
  }
  console.log('ok  profile server layout normalized items match');

  const folderIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const numericLayout = (ids) =>
    `{"serverLayout":{"items":[` +
    `{"type":"folder","id":"${ids[0]}","name":1.0,"guildIds":["${guilds[0]}"]},` +
    `{"type":"folder","id":"${ids[1]}","name":-0,"guildIds":["${guilds[1]}"]},` +
    `{"type":"folder","id":"${ids[2]}","name":12345678901234567890,"guildIds":["${guilds[3]}"]}` +
    `]}}`;
  const [nodeNumericLayout, rustNumericLayout] = await Promise.all([
    raw(nodePort, '/api/account/server-layout', 'PUT', nodeUser.cookie, numericLayout(folderIds)),
    raw(rustPort, '/api/account/server-layout', 'PUT', rustUser.cookie, numericLayout(folderIds)),
  ]);
  assert.equal(
    nodeNumericLayout.status,
    200,
    `Node numeric layout failed: ${JSON.stringify(nodeNumericLayout.body)}`,
  );
  assert.equal(
    rustNumericLayout.status,
    200,
    `Rust numeric layout failed: ${JSON.stringify(rustNumericLayout.body)}`,
  );
  assert.deepEqual(rustNumericLayout.body, nodeNumericLayout.body);
  assert.deepEqual(
    rustNumericLayout.body.serverLayout.items.map((item) => item.name),
    ['1', '0', '12345678901234567000'],
  );
  console.log('ok  profile server layout numeric names match');
}

async function compareMediaFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const tag = crypto.randomBytes(3).toString('hex');
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const binaryRequest = (port, pathname, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path: pathname, method, headers, timeout: 10_000, agent: false },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      request.on('timeout', () => request.destroy(new Error(`${pathname} timed out`)));
      request.on('error', reject);
      if (body !== undefined) request.write(body);
      request.end();
    });

  function mediaHeaders(headers) {
    return pickHeaders(headers, [
      'content-type',
      'cache-control',
      'content-disposition',
      'accept-ranges',
      'content-range',
      'content-length',
      ...API_SECURITY_HEADERS.slice(2),
    ]);
  }

  function apiHeaders(headers) {
    return pickHeaders(headers, API_SECURITY_HEADERS);
  }

  function jsonOf(answer) {
    return JSON.parse(answer.body.toString('utf8'));
  }

  async function compareServe(label, nodePath, rustPath, options = {}) {
    const base = {
      ...(options.method ? { method: options.method } : {}),
      ...(options.body === undefined ? {} : { body: options.body }),
    };
    const nodeOptions = {
      ...base,
      headers: { ...(options.headers ?? {}), ...(options.nodeHeaders ?? {}) },
    };
    const rustOptions = {
      ...base,
      headers: { ...(options.headers ?? {}), ...(options.rustHeaders ?? {}) },
    };
    const [nodeAnswer, rustAnswer] = await Promise.all([
      binaryRequest(nodePort, nodePath, nodeOptions),
      binaryRequest(rustPort, rustPath, rustOptions),
    ]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
    );
    const nodeJson = String(nodeAnswer.headers['content-type'] ?? '').includes('application/json');
    const rustJson = String(rustAnswer.headers['content-type'] ?? '').includes('application/json');
    assert.equal(rustJson, nodeJson, `${label}: JSON content type differs`);
    if (nodeJson) {
      assert.deepEqual(jsonOf(rustAnswer), jsonOf(nodeAnswer), `${label}: Rust JSON differs from Node`);
      assert.deepEqual(
        apiHeaders(rustAnswer.headers),
        apiHeaders(nodeAnswer.headers),
        `${label}: Rust JSON headers differ from Node`,
      );
    } else {
      assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust body differs from Node`);
      assert.deepEqual(
        mediaHeaders(rustAnswer.headers),
        mediaHeaders(nodeAnswer.headers),
        `${label}: Rust headers differ from Node`,
      );
    }
    console.log(`ok  media ${label}: Node and Rust match (status ${nodeAnswer.status})`);
    return { node: nodeAnswer, rust: rustAnswer };
  }

  async function bothUploadError(label, token, kind, extra, bytes, extraHeaders = {}) {
    const options = (port) => ({
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        ...(token ? { cookie: `cove_session=${token}` } : {}),
        ...extraHeaders,
      },
      ...(bytes === undefined ? {} : { body: bytes }),
    });
    const [nodeAnswer, rustAnswer] = await Promise.all([
      binaryRequest(nodePort, `/api/media?kind=${kind}${extra}`, options(nodePort)),
      binaryRequest(rustPort, `/api/media?kind=${kind}${extra}`, options(rustPort)),
    ]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
    );
    assert.deepEqual(jsonOf(rustAnswer), jsonOf(nodeAnswer), `${label}: Rust JSON differs from Node`);
    assert.deepEqual(
      apiHeaders(rustAnswer.headers),
      apiHeaders(nodeAnswer.headers),
      `${label}: Rust JSON headers differ from Node`,
    );
    console.log(`ok  media ${label}: Node and Rust match (status ${nodeAnswer.status})`);
    return { node: nodeAnswer, rust: rustAnswer };
  }

  function png(width, height) {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.write('IHDR', 12, 'latin1');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  }

  function gif(width, height) {
    const bytes = Buffer.alloc(16);
    bytes.write('GIF89a', 0, 'latin1');
    bytes.writeUInt16LE(width, 6);
    bytes.writeUInt16LE(height, 8);
    return bytes;
  }

  function mp4() {
    const bytes = Buffer.alloc(16);
    bytes.writeUInt32BE(12, 0);
    bytes.write('ftyp', 4, 'latin1');
    bytes.write('isom', 8, 'latin1');
    return bytes;
  }

  function wav(seconds) {
    const byteRate = 8000;
    const dataBytes = Math.round(seconds * byteRate);
    const bytes = Buffer.alloc(44 + dataBytes);
    bytes.write('RIFF', 0, 'latin1');
    bytes.writeUInt32LE(36 + dataBytes, 4);
    bytes.write('WAVE', 8, 'latin1');
    bytes.write('fmt ', 12, 'latin1');
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(byteRate, 24);
    bytes.writeUInt32LE(byteRate, 28);
    bytes.writeUInt16LE(1, 32);
    bytes.writeUInt16LE(8, 34);
    bytes.write('data', 36, 'latin1');
    bytes.writeUInt32LE(dataBytes, 40);
    return bytes;
  }

  async function seedUser(label, prefix, plan = 'free') {
    const suffix = crypto.randomBytes(3).toString('hex');
    const username = `md${prefix}${tag}${suffix}`;
    const id = `rust-media-${label}-${stamp}-${suffix}`;
    const token = `media-token-${label}-${stamp}-${suffix}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, plan)
       VALUES ($1, $2, 'Media User', 'x', '#112233', '1234', 'online', $3, $4, TRUE, $5)`,
      [id, username, Date.now(), `${username}@example.test`, plan],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Media browser', $4)`,
      [token, id, Date.now(), Date.now() + 60_000],
    );
    return { id, username, token };
  }

  function upload(port, token, kind, extra, bytes, extraHeaders = {}) {
    return binaryRequest(port, `/api/media?kind=${kind}${extra}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        ...(token ? { cookie: `cove_session=${token}` } : {}),
        ...extraHeaders,
      },
      ...(bytes === undefined ? {} : { body: bytes }),
    });
  }

  function checkMediaResponse(body, expectedMime, expectedName = null, expectedSize = null) {
    assert.deepEqual(Object.keys(body), ['media']);
    const media = body.media;
    assert.equal(media.mime, expectedMime);
    assert.match(media.id, uuidPattern);
    assert.equal(media.url, `/api/media/${media.id}`);
    if (expectedName === null) {
      assert.deepEqual(Object.keys(media).sort(), ['id', 'mime', 'url']);
    } else {
      assert.equal(media.name, expectedName);
      assert.equal(media.size, expectedSize);
      assert.deepEqual(Object.keys(media).sort(), ['id', 'mime', 'name', 'size', 'url']);
    }
  }

  async function checkStoredMedia(id, ownerId, kind, mime, bytes, name = null) {
    const result = await client.query(
      'SELECT owner_id, kind, mime, bytes, url, size, name FROM media WHERE id = $1',
      [id],
    );
    assert.equal(result.rows.length, 1, `media row ${id} exists`);
    const row = result.rows[0];
    assert.equal(row.owner_id, ownerId);
    assert.equal(row.kind, kind);
    assert.equal(row.mime, mime);
    assert.equal(row.url, null);
    assert.equal(row.size, bytes.length);
    assert.equal(row.name, name);
    assert.ok(Buffer.isBuffer(row.bytes));
    assert.deepEqual(row.bytes, bytes);
  }

  async function bothUploadSuccess(label, nodeUser, rustUser, kind, extra, bytes, mime, expectedName = null) {
    const [nodeAnswer, rustAnswer] = await Promise.all([
      upload(nodePort, nodeUser.token, kind, extra, bytes),
      upload(rustPort, rustUser.token, kind, extra, bytes),
    ]);
    assert.equal(nodeAnswer.status, 201, `Node ${label}: ${nodeAnswer.body}`);
    assert.equal(rustAnswer.status, 201, `Rust ${label}: ${rustAnswer.body}`);
    const nodeBody = jsonOf(nodeAnswer);
    const rustBody = jsonOf(rustAnswer);
    checkMediaResponse(nodeBody, mime, expectedName, expectedName === null ? null : bytes.length);
    checkMediaResponse(rustBody, mime, expectedName, expectedName === null ? null : bytes.length);
    assert.deepEqual(
      apiHeaders(rustAnswer.headers),
      apiHeaders(nodeAnswer.headers),
      `${label}: upload JSON headers differ`,
    );
    await checkStoredMedia(nodeBody.media.id, nodeUser.id, kind, mime, bytes, expectedName);
    await checkStoredMedia(rustBody.media.id, rustUser.id, kind, mime, bytes, expectedName);
    console.log(`ok  media ${label} upload shape and database state`);
    return { node: nodeBody.media, rust: rustBody.media };
  }

  await bothUploadError('signed out upload', null, 'avatar', '', png(1, 1));
  const shared = await seedUser('shared', 's');
  const nodeUser = await seedUser('node', 'n');
  const rustUser = await seedUser('rust', 'r');
  const outsider = await seedUser('outsider', 'o');

  for (const [label, kind, extra, bytes, headers] of [
    ['invalid kind', 'wrong', '', png(1, 1), {}],
    ['empty upload', 'avatar', '', undefined, {}],
    ['bad avatar bytes', 'avatar', '', Buffer.from('not an image'), {}],
    ['bad emoji type', 'emoji', '', Buffer.from('no'), {}],
    [
      'big emoji',
      'emoji',
      '',
      Buffer.concat([png(1, 1), Buffer.alloc(512 * 1024)]),
      {},
    ],
    ['bad sticker type', 'sticker', '', Buffer.from('no'), {}],
    [
      'unreadable sticker',
      'sticker',
      '',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]),
      {},
    ],
    ['big sticker size', 'sticker', '', png(513, 10), {}],
    ['bad sound type', 'sound', '', Buffer.from('no'), {}],
    [
      'unreadable sound',
      'sound',
      '',
      Buffer.from('RIFF\x00\x00\x00\x00WAVEjunk', 'latin1'),
      {},
    ],
    ['long sound', 'sound', '', wav(11), {}],
    ['bad video type', 'video', '', Buffer.from('no'), {}],
    ['duplicate kind', 'avatar&kind=bad', '', png(1, 1), {}],
    [
      'file over free cap',
      'file',
      '',
      undefined,
      { 'content-length': String(10 * 1024 * 1024 + 1) },
    ],
    [
      'video over cap',
      'video',
      '',
      undefined,
      { 'content-length': String(8 * 1024 * 1024 + 1) },
    ],
  ]) {
    await bothUploadError(label, shared.token, kind, extra, bytes, headers);
  }

  const avatarBytes = png(10, 10);
  const firstAvatar = await bothUploadSuccess(
    'avatar',
    nodeUser,
    rustUser,
    'avatar',
    '',
    avatarBytes,
    'image/png',
  );
  await compareServe(
    'public avatar',
    `/api/media/${firstAvatar.node.id}`,
    `/api/media/${firstAvatar.rust.id}`,
  );
  await compareServe(
    'avatar range',
    `/api/media/${firstAvatar.node.id}`,
    `/api/media/${firstAvatar.rust.id}`,
    { headers: { range: 'bytes=4-7' } },
  );
  await compareServe(
    'avatar suffix range',
    `/api/media/${firstAvatar.node.id}`,
    `/api/media/${firstAvatar.rust.id}`,
    { headers: { range: 'bytes=-4' } },
  );
  await compareServe(
    'avatar bad range',
    `/api/media/${firstAvatar.node.id}`,
    `/api/media/${firstAvatar.rust.id}`,
    { headers: { range: 'bytes=99-100' } },
  );
  await compareServe(
    'missing media id',
    '/api/media/not-a-uuid',
    '/api/media/not-a-uuid',
  );
  await compareServe(
    'missing media uuid',
    '/api/media/00000000-0000-4000-8000-000000000000',
    '/api/media/00000000-0000-4000-8000-000000000000',
  );

  const secondAvatarBytes = png(12, 12);
  const secondAvatar = await bothUploadSuccess(
    'avatar replacement',
    nodeUser,
    rustUser,
    'avatar',
    '',
    secondAvatarBytes,
    'image/png',
  );
  for (const [label, oldId] of [
    ['Node', firstAvatar.node.id],
    ['Rust', firstAvatar.rust.id],
  ]) {
    const count = await client.query('SELECT count(*)::int AS count FROM media WHERE id = $1', [oldId]);
    assert.equal(count.rows[0].count, 0, `${label} old avatar row removed`);
  }
  console.log('ok  media avatar replacement removes old rows');
  await compareServe(
    'replacement avatar',
    `/api/media/${secondAvatar.node.id}`,
    `/api/media/${secondAvatar.rust.id}`,
  );

  const fileBytes = Buffer.from([1, 2, 3, 4, 5]);
  const fileUpload = await bothUploadSuccess(
    'file',
    nodeUser,
    rustUser,
    'file',
    '&name=%20%20dir%2Freport.txt%00%20%20',
    fileBytes,
    'application/octet-stream',
    'dir report.txt',
  );
  await bothUploadSuccess(
    'file duplicate name',
    nodeUser,
    rustUser,
    'file',
    '&name=one.txt&name=two.txt',
    fileBytes,
    'application/octet-stream',
    'one.txt,two.txt',
  );
  await bothUploadSuccess(
    'file object name',
    nodeUser,
    rustUser,
    'file',
    '&name%5Bx%5D=y',
    fileBytes,
    'application/octet-stream',
    '[object Object]',
  );
  await compareServe(
    'file signed out',
    `/api/media/${fileUpload.node.id}`,
    `/api/media/${fileUpload.rust.id}`,
  );
  await compareServe(
    'file owner read',
    `/api/media/${fileUpload.node.id}`,
    `/api/media/${fileUpload.rust.id}`,
    {
      nodeHeaders: { cookie: `cove_session=${nodeUser.token}` },
      rustHeaders: { cookie: `cove_session=${rustUser.token}` },
    },
  );
  await compareServe(
    'file outsider read',
    `/api/media/${fileUpload.node.id}`,
    `/api/media/${fileUpload.rust.id}`,
    { headers: { cookie: `cove_session=${outsider.token}` } },
  );
  await compareServe(
    'file range',
    `/api/media/${fileUpload.node.id}`,
    `/api/media/${fileUpload.rust.id}`,
    {
      headers: { range: 'bytes=1-2' },
      nodeHeaders: { cookie: `cove_session=${nodeUser.token}` },
      rustHeaders: { cookie: `cove_session=${rustUser.token}` },
    },
  );

  const videoBytes = mp4();
  const videoUpload = await bothUploadSuccess(
    'video',
    nodeUser,
    rustUser,
    'video',
    '',
    videoBytes,
    'video/mp4',
  );
  await compareServe(
    'video signed out',
    `/api/media/${videoUpload.node.id}`,
    `/api/media/${videoUpload.rust.id}`,
  );
  await compareServe(
    'video owner read',
    `/api/media/${videoUpload.node.id}`,
    `/api/media/${videoUpload.rust.id}`,
    {
      nodeHeaders: { cookie: `cove_session=${nodeUser.token}` },
      rustHeaders: { cookie: `cove_session=${rustUser.token}` },
    },
  );

  const stickerBytes = png(512, 512);
  await bothUploadSuccess('sticker', nodeUser, rustUser, 'sticker', '', stickerBytes, 'image/png');
  await bothUploadSuccess('sound', nodeUser, rustUser, 'sound', '', wav(1), 'audio/wav');

  const guildId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const now = Date.now();
  await client.query(
    `INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
     VALUES ($1, 'Media Parity Guild', '#112233', $2, $3)`,
    [guildId, nodeUser.id, now],
  );
  for (const [userId, role] of [
    [nodeUser.id, 'owner'],
    [rustUser.id, 'member'],
  ]) {
    await client.query(
      `INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4)`,
      [guildId, userId, role, now],
    );
  }
  await client.query(
    `INSERT INTO channels (id, guild_id, name, type, position, created_at)
     VALUES ($1, $2, 'general', 'text', 0, $3)`,
    [channelId, guildId, now],
  );

  const emojiBytes = gif(10, 10);
  const nodeEmoji = await bothUploadSuccess(
    'emoji',
    nodeUser,
    rustUser,
    'emoji',
    '',
    emojiBytes,
    'image/gif',
  );
  await compareServe(
    'emoji before attach',
    `/api/media/${nodeEmoji.node.id}`,
    `/api/media/${nodeEmoji.rust.id}`,
    { headers: { cookie: `cove_session=${nodeUser.token}` } },
  );
  for (const [media, name] of [
    [nodeEmoji.node, 'node_party'],
    [nodeEmoji.rust, 'rust_party'],
  ]) {
    await client.query(
      `INSERT INTO guild_emojis (id, guild_id, name, media_id, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), guildId, name, media.id, now],
    );
  }
  await compareServe(
    'emoji signed out',
    `/api/media/${nodeEmoji.node.id}`,
    `/api/media/${nodeEmoji.rust.id}`,
  );
  await compareServe(
    'emoji member read',
    `/api/media/${nodeEmoji.node.id}`,
    `/api/media/${nodeEmoji.rust.id}`,
    { headers: { cookie: `cove_session=${rustUser.token}` } },
  );
  await compareServe(
    'emoji outsider read',
    `/api/media/${nodeEmoji.node.id}`,
    `/api/media/${nodeEmoji.rust.id}`,
    { headers: { cookie: `cove_session=${outsider.token}` } },
  );

  const channelBytes = png(20, 20);
  const channelMessage = await bothUploadSuccess(
    'channel message image',
    nodeUser,
    rustUser,
    'message',
    '',
    channelBytes,
    'image/png',
  );
  for (const media of [channelMessage.node, channelMessage.rust]) {
    await client.query(
      `INSERT INTO messages (id, channel_id, author_id, content, created_at, media_id)
       VALUES ($1, $2, $3, '', $4, $5)`,
      [crypto.randomUUID(), channelId, nodeUser.id, now, media.id],
    );
  }
  await compareServe(
    'channel media signed out',
    `/api/media/${channelMessage.node.id}`,
    `/api/media/${channelMessage.rust.id}`,
  );
  await compareServe(
    'channel media member read',
    `/api/media/${channelMessage.node.id}`,
    `/api/media/${channelMessage.rust.id}`,
    { headers: { cookie: `cove_session=${rustUser.token}` } },
  );
  await compareServe(
    'channel media outsider read',
    `/api/media/${channelMessage.node.id}`,
    `/api/media/${channelMessage.rust.id}`,
    { headers: { cookie: `cove_session=${outsider.token}` } },
  );
  await client.query(
    `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
     VALUES ($1, 'member', 0, 128)`,
    [channelId],
  );
  await compareServe(
    'channel media denied member',
    `/api/media/${channelMessage.node.id}`,
    `/api/media/${channelMessage.rust.id}`,
    { headers: { cookie: `cove_session=${rustUser.token}` } },
  );
  await compareServe(
    'channel media owner bypass',
    `/api/media/${channelMessage.node.id}`,
    `/api/media/${channelMessage.rust.id}`,
    { headers: { cookie: `cove_session=${nodeUser.token}` } },
  );
  const roleId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, created_at)
     VALUES ($1, $2, 'Viewer', '#9aa4b2', 0, 1, $3)`,
    [roleId, guildId, now],
  );
  await client.query(
    `INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)`,
    [guildId, rustUser.id, roleId],
  );
  await client.query(
    `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
     VALUES ($1, $2, 128, 0)`,
    [channelId, roleId],
  );
  await compareServe(
    'channel media allowed role',
    `/api/media/${channelMessage.node.id}`,
    `/api/media/${channelMessage.rust.id}`,
    { headers: { cookie: `cove_session=${rustUser.token}` } },
  );

  const dmBytes = png(30, 30);
  const dmUpload = await bothUploadSuccess(
    'dm message image',
    nodeUser,
    rustUser,
    'message',
    '',
    dmBytes,
    'image/png',
  );
  const dmId = crypto.randomUUID();
  await client.query(
    `INSERT INTO dms (id, user_a, user_b, created_at) VALUES ($1, $2, $3, $4)`,
    [dmId, nodeUser.id, rustUser.id, now],
  );
  for (const media of [dmUpload.node, dmUpload.rust]) {
    await client.query(
      `INSERT INTO dm_messages (id, dm_id, author_id, content, created_at, media_id)
       VALUES ($1, $2, $3, '', $4, $5)`,
      [crypto.randomUUID(), dmId, nodeUser.id, now, media.id],
    );
  }
  await compareServe(
    'dm media signed out',
    `/api/media/${dmUpload.node.id}`,
    `/api/media/${dmUpload.rust.id}`,
  );
  await compareServe(
    'dm media member read',
    `/api/media/${dmUpload.node.id}`,
    `/api/media/${dmUpload.rust.id}`,
    { headers: { cookie: `cove_session=${rustUser.token}` } },
  );
  await compareServe(
    'dm media outsider read',
    `/api/media/${dmUpload.node.id}`,
    `/api/media/${dmUpload.rust.id}`,
    { headers: { cookie: `cove_session=${outsider.token}` } },
  );

  const r2Id = crypto.randomUUID();
  await client.query(
    `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
     VALUES ($1, $2, 'avatar', 'image/png', NULL, 'media/example-object', 10, $3)`,
    [r2Id, nodeUser.id, now],
  );
  await compareServe('r2 row unavailable', `/api/media/${r2Id}`, `/api/media/${r2Id}`);
}

const s3Objects = new Map();

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacBuf(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function verifyS3Request(request, pathname, body) {
  const method = request.method;
  const auth = String(request.headers.authorization ?? '');
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
  if (!match) return false;
  const [, access, dateStamp, region, service, signedHeaders, signature] = match;
  if (access !== 'test-key' || region !== 'auto' || service !== 's3') return false;
  const amzDate = String(request.headers['x-amz-date'] ?? '');
  if (!amzDate.startsWith(dateStamp) || !amzDate.endsWith('Z')) return false;
  const names = signedHeaders.split(';');
  if (!names.includes('host')) return false;
  for (const name of names) {
    if (request.headers[name] === undefined) return false;
  }
  const payloadHash = String(request.headers['x-amz-content-sha256'] ?? sha256Hex(Buffer.alloc(0)));
  if (method === 'PUT' && payloadHash !== sha256Hex(body)) return false;
  const canonicalHeaders = names
    .map((name) => `${name}:${String(request.headers[name]).trim()}\n`)
    .join('');
  const canonicalRequest = [method, pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');
  const signingKey = hmacBuf(
    hmacBuf(hmacBuf(hmacBuf(Buffer.from('AWS4test-secret', 'utf8'), dateStamp), region), service),
    'aws4_request',
  );
  const expected = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

const s3Server = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const pathname = request.url ?? '/';
    const body = Buffer.concat(chunks);
    if (!verifyS3Request(request, pathname, body)) {
      response.writeHead(403, { 'content-type': 'text/plain' });
      response.end('bad signature');
      return;
    }
    if (request.method === 'PUT') {
      s3Objects.set(pathname, {
        body: Buffer.from(body),
        contentType: String(request.headers['content-type'] ?? 'application/octet-stream'),
      });
      response.writeHead(200);
      response.end();
      return;
    }
    if (request.method === 'GET') {
      const item = s3Objects.get(pathname);
      if (!item) {
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
        return;
      }
      let piece = item.body;
      let status = 200;
      const headers = { 'content-type': item.contentType };
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ''));
      if (range && item.body.length > 0) {
        let start;
        let end;
        if (range[1] === '' && range[2] !== '') {
          start = Math.max(0, item.body.length - Number(range[2]));
          end = item.body.length - 1;
        } else {
          start = range[1] ? Number(range[1]) : 0;
          end = range[2] ? Number(range[2]) : item.body.length - 1;
        }
        if (start > end || start >= item.body.length) {
          response.writeHead(416, { 'content-range': `bytes */${item.body.length}` });
          response.end();
          return;
        }
        end = Math.min(end, item.body.length - 1);
        status = 206;
        piece = item.body.subarray(start, end + 1);
        headers['content-range'] = `bytes ${start}-${end}/${item.body.length}`;
      }
      headers['content-length'] = String(piece.length);
      response.writeHead(status, headers);
      response.end(piece);
      return;
    }
    if (request.method === 'DELETE') {
      const existed = s3Objects.delete(pathname);
      response.writeHead(existed ? 204 : 404);
      response.end();
      return;
    }
    response.writeHead(405);
    response.end();
  });
});
await new Promise((resolve) => s3Server.listen(0, '127.0.0.1', resolve));
const s3Port = s3Server.address().port;
const r2TestEnv = {
  R2_ACCOUNT_ID: 'test-account',
  R2_ACCESS_KEY_ID: 'test-key',
  R2_SECRET_ACCESS_KEY: 'test-secret',
  R2_BUCKET: 'cove-test',
  R2_ENDPOINT: `http://127.0.0.1:${s3Port}`,
};

const rtcRequests = [];
const rtcServer = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const pathname = request.url ?? '';
    rtcRequests.push({
      path: pathname,
      method: request.method,
      auth: request.headers.authorization ?? '',
      contentType: request.headers['content-type'] ?? '',
      body,
    });
    if (pathname.includes('fail-key')) {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'down' }));
      return;
    }
    if (
      request.method === 'POST' &&
      pathname === '/v1/turn/keys/key%20one/credentials/generate-ice-servers'
    ) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:cf-edge.test'] },
            {
              urls: ['turn:cf.test:3478', 'turns:cf.test:5349'],
              username: 'cf-user',
              credential: 'cf-pass',
            },
            { urls: 'turn:later.test', username: 'later', credential: 'later' },
          ],
        }),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not found' }));
  });
});
await new Promise((resolve) => rtcServer.listen(0, '127.0.0.1', resolve));
const rtcPort = rtcServer.address().port;
const rtcBase = `http://127.0.0.1:${rtcPort}`;
const vapidPublicKey = 'BKoEwJnz1le3xy1lvE7llukCB1uwMZbhV5jFRWEYZ_ZvoAwRxLFc8z8Gykle41bxE8o8H592tsCZk3u2t6AssoI';
const vapidPrivateKey = 'aMcExL-CwENdCrctMOyp6VaZqd3YV9qRwWa_ZKPCIOg';
const rtcTestEnv = {
  VAPID_PUBLIC_KEY: vapidPublicKey,
  VAPID_PRIVATE_KEY: vapidPrivateKey,
  CF_TURN_KEY_ID: 'key one',
  CF_TURN_KEY_API_TOKEN: 'cf-token',
  CF_TURN_TTL: '7200',
  CF_TURN_API_BASE: rtcBase,
  STUN_URLS: 'stun:edge.test',
  TURN_URLS: 'turn:fallback.test',
  TURN_USERNAME: 'fallback-user',
  TURN_PASSWORD: 'fallback-pass',
};
const rtcStaticEnv = {
  CF_TURN_KEY_ID: 'fail-key',
  CF_TURN_KEY_API_TOKEN: 'cf-token',
  CF_TURN_API_BASE: rtcBase,
  STUN_URLS: 'stun:static.test',
  TURN_URLS: 'turn:static.test,turns:static.test',
  TURN_USERNAME: 'static-user',
  TURN_PASSWORD: 'static-pass',
};

async function compareMiddlewareFlows(nodePort, rustPort, auth) {
  const call = async (label, pathname, options = {}) => {
    const [nodeAnswer, rustAnswer] = await Promise.all([
      requestApi(nodePort, pathname, options),
      requestApi(rustPort, pathname, options),
    ]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `middleware ${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status} (Node ${JSON.stringify(nodeAnswer.body)}, Rust ${JSON.stringify(rustAnswer.body)})`,
    );
    assert.deepEqual(rustAnswer.body, nodeAnswer.body, `middleware ${label}: Rust JSON differs from Node`);
    const names = [...API_SECURITY_HEADERS, 'x-ratelimit-limit', 'x-ratelimit-remaining'];
    assert.deepEqual(
      pickHeaders(rustAnswer.headers, names),
      pickHeaders(nodeAnswer.headers, names),
      `middleware ${label}: Rust headers differ from Node`,
    );
    console.log(`ok  middleware ${label}: Node and Rust match (status ${nodeAnswer.status})`);
    return { node: nodeAnswer, rust: rustAnswer };
  };

  const config = await call('config headers', '/api/config', {
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  assert.equal(config.node.headers['x-ratelimit-limit'], '300');
  assert.equal(config.node.headers['x-ratelimit-remaining'], '298');
  assert.equal(config.node.headers['cache-control'], 'no-store');
  assert.equal(config.node.headers['content-type'], 'application/json; charset=utf-8');
  assert.ok(String(config.node.headers['content-security-policy']).includes("default-src 'self'"));

  const blockedOrigin = await call('cross-site Origin blocked', '/api/auth/logout', {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(blockedOrigin.node.status, 403);
  assert.equal(blockedOrigin.node.headers['cache-control'], undefined);
  const blockedFetch = await call('cross-site Sec-Fetch-Site blocked', '/api/auth/logout', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'cross-site' },
    autoOrigin: false,
  });
  assert.equal(blockedFetch.node.status, 403);
  const missingOrigin = await call('missing Origin blocked', '/api/auth/logout', {
    method: 'POST',
    autoOrigin: false,
  });
  assert.equal(missingOrigin.node.status, 403);
  await call('same-origin allowed', '/api/auth/logout', {
    method: 'POST',
    headers: { host: 'chat.example.test', origin: 'http://chat.example.test' },
  });

  const loginBody = Buffer.from(JSON.stringify({ username: 'no_such_user_mw', password: 'wrong' }));
  await call('gzip JSON body', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: zlib.gzipSync(loginBody),
  });
  await call('deflate JSON body', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'deflate' },
    body: zlib.deflateSync(loginBody),
  });
  await call('unsupported encoding', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'br' },
    body: '{}',
  });
  await call('malformed JSON', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad',
  });
  await call('primitive JSON', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '"hello"',
  });
  await call('oversize JSON', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'a'.repeat(100 * 1024) }),
  });
  await call('non-JSON body', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'hello',
  });
  await call('activity+json is not JSON', '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/activity+json' },
    body: '{bad',
  });

  const [nodeApiary, rustApiary] = await Promise.all([
    rawRequest(nodePort, '/apiary', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    }),
    rawRequest(rustPort, '/apiary', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    }),
  ]);
  assert.equal(nodeApiary.status, 404, 'Node /apiary should be 404');
  assert.equal(rustApiary.status, 404, 'Rust /apiary should be 404');
  for (const answer of [nodeApiary, rustApiary]) {
    assert.equal(answer.headers['x-ratelimit-limit'], undefined, '/apiary must skip API rate limits');
    assert.equal(answer.headers['x-ratelimit-remaining'], undefined, '/apiary must skip API rate limits');
    assert.equal(answer.headers['cache-control'], undefined, '/apiary must skip API no-store');
    assert.equal(answer.headers['x-content-type-options'], 'nosniff');
  }
  const [nodeApiaryJson, rustApiaryJson] = await Promise.all([
    rawRequest(nodePort, '/apiary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    }),
    rawRequest(rustPort, '/apiary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    }),
  ]);
  assert.equal(nodeApiaryJson.status, 400);
  assert.equal(rustApiaryJson.status, 400);
  assert.deepEqual(
    JSON.parse(rustApiaryJson.body.toString('utf8')),
    JSON.parse(nodeApiaryJson.body.toString('utf8')),
  );
  for (const answer of [nodeApiaryJson, rustApiaryJson]) {
    assert.equal(answer.headers['x-ratelimit-limit'], undefined);
    assert.equal(answer.headers['cache-control'], undefined);
    assert.equal(answer.headers['content-type'], 'application/json; charset=utf-8');
  }
  console.log('ok  middleware non-API path /apiary matches Node (404, no API headers, JSON body rules)');

  let writeHit = null;
  for (let i = 0; i < 130; i += 1) {
    const [nodeAnswer, rustAnswer] = await Promise.all([
      requestApi(nodePort, '/api/auth/logout', { method: 'POST' }),
      requestApi(rustPort, '/api/auth/logout', { method: 'POST' }),
    ]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `middleware write limit iteration ${i}: Rust ${rustAnswer.status} != Node ${nodeAnswer.status}`,
    );
    if (nodeAnswer.status === 429) {
      assert.deepEqual(rustAnswer.body, nodeAnswer.body);
      const names = [
        ...API_SECURITY_HEADERS,
        'x-ratelimit-limit',
        'x-ratelimit-remaining',
        'retry-after',
      ];
      const nodeHeaders = pickHeaders(nodeAnswer.headers, names);
      const rustHeaders = pickHeaders(rustAnswer.headers, names);
      assert.equal(nodeHeaders['x-ratelimit-limit'], '120');
      assert.equal(nodeHeaders['x-ratelimit-remaining'], '0');
      assert.equal(rustHeaders['x-ratelimit-limit'], '120');
      assert.equal(rustHeaders['x-ratelimit-remaining'], '0');
      assert.ok(Number(nodeHeaders['retry-after']) >= 1);
      assert.ok(Number(rustHeaders['retry-after']) >= 1);
      delete nodeHeaders['retry-after'];
      delete rustHeaders['retry-after'];
      assert.equal(nodeHeaders['cache-control'], undefined);
      assert.deepEqual(rustHeaders, nodeHeaders, 'middleware write limit: headers differ');
      writeHit = i + 1;
      break;
    }
    assert.equal(nodeAnswer.body?.ok, true);
  }
  assert.ok(writeHit, 'write rate limit did not trigger');
  console.log(`ok  middleware write rate limit: Node and Rust match (iteration ${writeHit})`);

  let readHit = null;
  for (let i = 0; i < 520; i += 1) {
    const options = { headers: { cookie: auth.cookie } };
    const [nodeAnswer, rustAnswer] = await Promise.all([
      requestApi(nodePort, '/api/names/policy', options),
      requestApi(rustPort, '/api/names/policy', options),
    ]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `middleware read limit iteration ${i}: Rust ${rustAnswer.status} != Node ${nodeAnswer.status}`,
    );
    if (nodeAnswer.status === 429) {
      assert.deepEqual(rustAnswer.body, nodeAnswer.body);
      const names = [
        ...API_SECURITY_HEADERS,
        'x-ratelimit-limit',
        'x-ratelimit-remaining',
        'retry-after',
      ];
      const nodeHeaders = pickHeaders(nodeAnswer.headers, names);
      const rustHeaders = pickHeaders(rustAnswer.headers, names);
      assert.equal(nodeHeaders['x-ratelimit-limit'], '600');
      assert.equal(nodeHeaders['x-ratelimit-remaining'], '0');
      assert.equal(rustHeaders['x-ratelimit-limit'], '600');
      assert.equal(rustHeaders['x-ratelimit-remaining'], '0');
      assert.ok(Number(nodeHeaders['retry-after']) >= 1);
      assert.ok(Number(rustHeaders['retry-after']) >= 1);
      delete nodeHeaders['retry-after'];
      delete rustHeaders['retry-after'];
      assert.deepEqual(rustHeaders, nodeHeaders, 'middleware read limit: headers differ');
      readHit = i + 1;
      break;
    }
    assert.equal(nodeAnswer.status, 200);
  }
  assert.ok(readHit, 'read rate limit did not trigger');
  console.log(`ok  middleware read rate limit: Node and Rust match (iteration ${readHit})`);

  let heavyHit = null;
  for (let i = 0; i < 305; i += 1) {
    const [nodeAnswer, rustAnswer] = await Promise.all([
      requestApi(nodePort, '/api/config'),
      requestApi(rustPort, '/api/config'),
    ]);
    assert.equal(
      rustAnswer.status,
      nodeAnswer.status,
      `middleware heavy limit iteration ${i}: Rust ${rustAnswer.status} != Node ${nodeAnswer.status}`,
    );
    if (nodeAnswer.status === 429) {
      assert.deepEqual(rustAnswer.body, nodeAnswer.body);
      const names = [
        ...API_SECURITY_HEADERS,
        'x-ratelimit-limit',
        'x-ratelimit-remaining',
        'retry-after',
      ];
      const nodeHeaders = pickHeaders(nodeAnswer.headers, names);
      const rustHeaders = pickHeaders(rustAnswer.headers, names);
      assert.equal(nodeHeaders['x-ratelimit-limit'], '300');
      assert.equal(nodeHeaders['x-ratelimit-remaining'], '0');
      assert.equal(rustHeaders['x-ratelimit-limit'], '300');
      assert.equal(rustHeaders['x-ratelimit-remaining'], '0');
      assert.ok(Number(nodeHeaders['retry-after']) >= 1);
      assert.ok(Number(rustHeaders['retry-after']) >= 1);
      delete nodeHeaders['retry-after'];
      delete rustHeaders['retry-after'];
      assert.deepEqual(rustHeaders, nodeHeaders, 'middleware heavy limit: headers differ');
      heavyHit = i + 1;
      break;
    }
    assert.equal(nodeAnswer.status, 200);
  }
  assert.ok(heavyHit, 'heavy rate limit did not trigger');
  console.log(`ok  middleware heavy rate limit: Node and Rust match (iteration ${heavyHit})`);

  const [nodeStatus, rustStatus] = await Promise.all([
    requestApi(nodePort, '/api/status'),
    requestApi(rustPort, '/api/status'),
  ]);
  assert.equal(nodeStatus.status, 200);
  assert.equal(rustStatus.status, 200);
  for (const answer of [nodeStatus, rustStatus]) {
    assert.equal(answer.headers['x-ratelimit-limit'], undefined);
    assert.equal(answer.headers['x-ratelimit-remaining'], undefined);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(answer.headers['content-type'], 'application/json; charset=utf-8');
  }
  const nodeStatusBody = nodeStatus.body;
  const rustStatusBody = rustStatus.body;
  const statusKeys = [
    'checkedAt',
    'checkedServers',
    'countsAt',
    'data',
    'database',
    'email',
    'ok',
    'peerNetwork',
    'region',
    'regionName',
    'servers',
    'socket',
    'totalServers',
    'uptimeSeconds',
    'version',
    'voice',
    'voiceRooms',
  ].sort();
  assert.deepEqual(Object.keys(rustStatusBody).sort(), statusKeys, 'status: Rust fields differ from Node');
  assert.deepEqual(Object.keys(nodeStatusBody).sort(), statusKeys, 'status: Node fields differ');
  for (const key of ['ok', 'version', 'region', 'regionName', 'database']) {
    assert.equal(typeof rustStatusBody[key], typeof nodeStatusBody[key], `status ${key} type differs`);
  }
  assert.equal(typeof rustStatusBody.uptimeSeconds, 'number');
  assert.equal(typeof rustStatusBody.checkedAt, 'number');
  assert.equal(rustStatusBody.database, nodeStatusBody.database, 'status database differs');
  assert.deepEqual(rustStatusBody.servers, nodeStatusBody.servers, 'status servers differ');
  assert.equal(rustStatusBody.checkedServers, nodeStatusBody.checkedServers, 'status checkedServers differs');
  assert.equal(rustStatusBody.totalServers, nodeStatusBody.totalServers, 'status totalServers differs');
  assert.equal(rustStatusBody.voiceRooms, nodeStatusBody.voiceRooms, 'status voiceRooms differs');
  assert.deepEqual(Object.keys(rustStatusBody.socket).sort(), Object.keys(nodeStatusBody.socket).sort(), 'status socket fields differ');
  assert.equal(typeof rustStatusBody.socket.connections, 'number');
  assert.equal(typeof rustStatusBody.socket.slowDownCloses, 'number');
  assert.deepEqual(rustStatusBody.peerNetwork, nodeStatusBody.peerNetwork, 'status peerNetwork differs');
  assert.deepEqual(Object.keys(rustStatusBody.voice).sort(), Object.keys(nodeStatusBody.voice).sort(), 'status voice fields differ');
  assert.equal(rustStatusBody.voice.localSeats, nodeStatusBody.voice.localSeats, 'status localSeats differs');
  assert.deepEqual(Object.keys(rustStatusBody.voice.drift).sort(), Object.keys(nodeStatusBody.voice.drift).sort(), 'status drift fields differ');
  assert.equal(rustStatusBody.voice.drift.state, nodeStatusBody.voice.drift.state, 'status drift state differs');
  assert.deepEqual(Object.keys(rustStatusBody.email).sort(), Object.keys(nodeStatusBody.email).sort(), 'status email fields differ');
  assert.equal(rustStatusBody.email.state, nodeStatusBody.email.state, 'status email state differs');
  assert.equal(typeof rustStatusBody.email.checkedAt, typeof nodeStatusBody.email.checkedAt);
  assert.equal(rustStatusBody.data === null, nodeStatusBody.data === null, 'status data presence differs');
  if (rustStatusBody.data !== null && nodeStatusBody.data !== null) {
    assert.deepEqual(Object.keys(rustStatusBody.data).sort(), Object.keys(nodeStatusBody.data).sort(), 'status data fields differ');
    for (const key of ['users', 'guilds', 'messages']) {
      assert.equal(typeof rustStatusBody.data[key], 'number');
    }
  }
  console.log('ok  middleware status route skips rate limits and matches Node status fields');
}

async function compareR2Flows(nodePort, rustPort) {
  const tag = crypto.randomBytes(3).toString('hex');
  const createdAt = Date.now();
  const seedUser = async (label) => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const username = `r2${label}${tag}${suffix}`;
    const id = `rust-r2-${label}-${tag}-${suffix}`;
    const token = `r2-token-${label}-${tag}-${suffix}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, plan)
       VALUES ($1, $2, 'R2 User', 'x', '#112233', '1234', 'online', $3, $4, TRUE, 'free')`,
      [id, username, createdAt, `${username}@example.test`],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'R2 browser', $4)`,
      [token, id, createdAt, createdAt + 60_000],
    );
    return { id, username, token, cookie: `cove_session=${token}` };
  };
  const nodeUser = await seedUser('n');
  const rustUser = await seedUser('r');
  const png = (width, height) => {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.write('IHDR', 12, 'latin1');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };
  const upload = async (port, user, kind, bytes) => {
    const answer = await requestApi(port, `/api/media?kind=${kind}`, {
      method: 'POST',
      headers: { cookie: user.cookie, 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    assert.equal(answer.status, 201, `R2 upload ${kind} failed: ${JSON.stringify(answer.body)}`);
    return answer.body.media;
  };
  const uploadedIds = [];
  const avatarBytes = png(10, 10);
  const nodeAvatar = await upload(nodePort, nodeUser, 'avatar', avatarBytes);
  const rustAvatar = await upload(rustPort, rustUser, 'avatar', avatarBytes);
  for (const [label, media] of [['Node', nodeAvatar], ['Rust', rustAvatar]]) {
    uploadedIds.push(media.id);
    const row = await client.query('SELECT bytes, url, size FROM media WHERE id = $1', [media.id]);
    assert.equal(row.rowCount, 1, `${label} R2 media row missing`);
    assert.equal(row.rows[0].bytes, null, `${label} R2 media row stores bytes`);
    assert.equal(row.rows[0].url, `media/${media.id}`, `${label} R2 media row URL differs`);
    assert.equal(row.rows[0].size, avatarBytes.length);
    const object = s3Objects.get(`/cove-test/media/${media.id}`);
    assert.ok(object, `${label} R2 object was not stored with a valid signature`);
    assert.deepEqual(object.body, avatarBytes, `${label} R2 object bytes differ`);
    assert.equal(object.contentType, 'image/png');
  }
  console.log('ok  R2 upload: Node and Rust sign, store bytes and save the same row shape');

  const [nodeServe, rustServe] = await Promise.all([
    rawRequest(nodePort, `/api/media/${nodeAvatar.id}`),
    rawRequest(rustPort, `/api/media/${rustAvatar.id}`),
  ]);
  assert.equal(nodeServe.status, 200);
  assert.equal(rustServe.status, 200);
  assert.deepEqual(rustServe.body, nodeServe.body);
  assert.deepEqual(rustServe.body, avatarBytes);
  const serveNames = ['content-type', 'cache-control', 'content-length', 'content-disposition', 'accept-ranges', ...API_SECURITY_HEADERS.slice(2)];
  assert.deepEqual(
    pickHeaders(rustServe.headers, serveNames),
    pickHeaders(nodeServe.headers, serveNames),
    'R2 serve headers differ',
  );
  const [nodeRange, rustRange] = await Promise.all([
    rawRequest(nodePort, `/api/media/${nodeAvatar.id}`, { headers: { range: 'bytes=1-4' } }),
    rawRequest(rustPort, `/api/media/${rustAvatar.id}`, { headers: { range: 'bytes=1-4' } }),
  ]);
  assert.equal(nodeRange.status, 206);
  assert.equal(rustRange.status, 206);
  assert.deepEqual(rustRange.body, nodeRange.body);
  assert.deepEqual(rustRange.body, avatarBytes.subarray(1, 5));
  const rangeNames = ['content-type', 'cache-control', 'content-length', 'content-range', 'accept-ranges', ...API_SECURITY_HEADERS.slice(2)];
  assert.deepEqual(
    pickHeaders(rustRange.headers, rangeNames),
    pickHeaders(nodeRange.headers, rangeNames),
    'R2 range headers differ',
  );
  console.log('ok  R2 serve and range: Node and Rust match');

  const missingId = crypto.randomUUID();
  await client.query(
    `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
     VALUES ($1, $2, 'avatar', 'image/png', NULL, $3, 10, $4)`,
    [missingId, nodeUser.id, `media/${crypto.randomUUID()}`, createdAt],
  );
  uploadedIds.push(missingId);
  const [nodeMissing, rustMissing] = await Promise.all([
    rawRequest(nodePort, `/api/media/${missingId}`),
    rawRequest(rustPort, `/api/media/${missingId}`),
  ]);
  assert.equal(nodeMissing.status, 404);
  assert.equal(rustMissing.status, 404);
  assert.deepEqual(JSON.parse(rustMissing.body.toString('utf8')), JSON.parse(nodeMissing.body.toString('utf8')));
  assert.deepEqual(
    pickHeaders(rustMissing.headers, API_SECURITY_HEADERS),
    pickHeaders(nodeMissing.headers, API_SECURITY_HEADERS),
    'R2 missing object JSON headers differ',
  );
  console.log('ok  R2 missing object: Node and Rust both return 404');

  const bgBytesOne = png(12, 12);
  const bgBytesTwo = png(14, 14);
  const nodeBgOne = await upload(nodePort, nodeUser, 'background', bgBytesOne);
  const nodeBgTwo = await upload(nodePort, nodeUser, 'background', bgBytesTwo);
  const rustBgOne = await upload(rustPort, rustUser, 'background', bgBytesOne);
  const rustBgTwo = await upload(rustPort, rustUser, 'background', bgBytesTwo);
  uploadedIds.push(nodeBgOne.id, nodeBgTwo.id, rustBgOne.id, rustBgTwo.id);
  const patch = async (port, user, id) => {
    const answer = await requestApi(port, '/api/me', {
      method: 'PATCH',
      headers: { cookie: user.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ backgroundMediaId: id }),
    });
    assert.equal(answer.status, 200, `R2 background patch failed: ${JSON.stringify(answer.body)}`);
    return answer;
  };
  const stableUser = (user) => {
    const { id, username, avatarUrl, bannerUrl, backgroundUrl, ...rest } = user;
    return rest;
  };
  const [nodeFirst, rustFirst] = await Promise.all([
    patch(nodePort, nodeUser, nodeBgOne.id),
    patch(rustPort, rustUser, rustBgOne.id),
  ]);
  assert.deepEqual(stableUser(rustFirst.body.user), stableUser(nodeFirst.body.user));
  assert.equal(nodeFirst.body.user.backgroundUrl, `/api/media/${nodeBgOne.id}`);
  assert.equal(rustFirst.body.user.backgroundUrl, `/api/media/${rustBgOne.id}`);
  const [nodePatch, rustPatch] = await Promise.all([
    patch(nodePort, nodeUser, nodeBgTwo.id),
    patch(rustPort, rustUser, rustBgTwo.id),
  ]);
  assert.deepEqual(stableUser(rustPatch.body.user), stableUser(nodePatch.body.user));
  assert.equal(nodePatch.body.user.backgroundUrl, `/api/media/${nodeBgTwo.id}`);
  assert.equal(rustPatch.body.user.backgroundUrl, `/api/media/${rustBgTwo.id}`);
  assert.deepEqual(
    pickHeaders(rustPatch.headers, API_SECURITY_HEADERS),
    pickHeaders(nodePatch.headers, API_SECURITY_HEADERS),
    'R2 background patch headers differ',
  );
  for (const [label, oldMedia, newMedia] of [
    ['Node', nodeBgOne, nodeBgTwo],
    ['Rust', rustBgOne, rustBgTwo],
  ]) {
    const oldKey = `/cove-test/media/${oldMedia.id}`;
    const newKey = `/cove-test/media/${newMedia.id}`;
    assert.ok(s3Objects.has(newKey), `${label} new background object missing`);
    assert.equal(s3Objects.has(oldKey), false, `${label} old background object was not deleted`);
    const oldRow = await client.query('SELECT 1 FROM media WHERE id = $1', [oldMedia.id]);
    assert.equal(oldRow.rowCount, 0, `${label} old background row was not deleted`);
    const newRow = await client.query('SELECT url FROM media WHERE id = $1', [newMedia.id]);
    assert.equal(newRow.rowCount, 1);
    assert.equal(newRow.rows[0].url, `media/${newMedia.id}`);
  }
  console.log('ok  R2 background replacement: Node and Rust delete the old object and row');

  await client.query('DELETE FROM media WHERE id = ANY($1::text[])', [uploadedIds]);
  for (const id of uploadedIds) s3Objects.delete(`/cove-test/media/${id}`);
  await client.query('UPDATE users SET background_media_id = NULL WHERE id = $1 OR id = $2', [
    nodeUser.id,
    rustUser.id,
  ]);
}

async function bothJson(label, pathname, { method = 'GET', nodeHeaders = {}, rustHeaders = {}, body, nodeBody, rustBody, compareHeaders = true } = {}) {
  const sendNodeBody = nodeBody !== undefined ? nodeBody : body;
  const sendRustBody = rustBody !== undefined ? rustBody : body;
  const options = (headers, payload) => ({
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const [nodeAnswer, rustAnswer] = await Promise.all([
    requestApi(nodePortGlobal, pathname, options(nodeHeaders, sendNodeBody)),
    requestApi(rustPortGlobal, pathname, options(rustHeaders, sendRustBody)),
  ]);
  assert.equal(
    rustAnswer.status,
    nodeAnswer.status,
    `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status} (Node ${JSON.stringify(nodeAnswer.body)}, Rust ${JSON.stringify(rustAnswer.body)})`,
  );
  assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust JSON differs from Node`);
  if (compareHeaders) {
    assert.deepEqual(
      pickHeaders(rustAnswer.headers, API_SECURITY_HEADERS),
      pickHeaders(nodeAnswer.headers, API_SECURITY_HEADERS),
      `${label}: Rust JSON headers differ from Node`,
    );
  }
  console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
  return { node: nodeAnswer, rust: rustAnswer };
}

let nodePortGlobal = 0;
let rustPortGlobal = 0;

async function comparePushAndRtcDefault(nodePort, rustPort, auth) {
  await bothJson('rtc-config signed out', '/api/rtc-config');
  await bothJson('rtc-config default STUN', '/api/rtc-config', {
    nodeHeaders: auth.headers,
    rustHeaders: auth.headers,
  });
  const key = await bothJson('push key disabled', '/api/push/key');
  assert.deepEqual(key.node.body, { enabled: false, publicKey: null });
  const headers = {
    ...auth.headers,
    'content-type': 'application/json',
  };
  const endpoint = 'https://fcm.googleapis.com/fcm/send/disabled-test';
  const off = await bothJson('push subscribe disabled', '/api/push/subscribe', {
    method: 'POST',
    nodeHeaders: headers,
    rustHeaders: headers,
    body: JSON.stringify({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
  });
  assert.equal(off.node.status, 503);
  assert.deepEqual(off.node.body, { error: 'Notices are off on this server.' });
  await bothJson('push unsubscribe signed out', '/api/push/unsubscribe', {
    method: 'POST',
    nodeHeaders: { 'content-type': 'application/json' },
    rustHeaders: { 'content-type': 'application/json' },
    body: '{}',
  });
}

async function comparePushAndRtcCloudflare(nodePort, rustPort, cleanupUsernames, stamp) {
  const tag = crypto.randomBytes(3).toString('hex');
  const createdAt = Date.now();
  const seed = async (label) => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const username = `ps${label}${tag}${suffix}`;
    const id = `rust-push-${label}-${stamp}-${suffix}`;
    const token = `push-token-${label}-${stamp}-${suffix}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, plan)
       VALUES ($1, $2, 'Push User', 'x', '#112233', '1234', 'online', $3, $4, TRUE, 'free')`,
      [id, username, createdAt, `${username}@example.test`],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Push browser', $4)`,
      [token, id, createdAt, createdAt + 60_000],
    );
    return { id, username, token, cookie: `cove_session=${token}` };
  };
  const nodeUser = await seed('n');
  const rustUser = await seed('r');
  const jsonHeaders = (user) => ({ cookie: user.cookie, 'content-type': 'application/json' });
  const call = (label, pathname, { method = 'POST', body, signedOut = false } = {}) =>
    bothJson(label, pathname, {
      method,
      nodeHeaders: signedOut ? { 'content-type': 'application/json' } : jsonHeaders(nodeUser),
      rustHeaders: signedOut ? { 'content-type': 'application/json' } : jsonHeaders(rustUser),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const key = await bothJson('push key enabled', '/api/push/key');
  assert.deepEqual(key.node.body, { enabled: true, publicKey: vapidPublicKey });
  await call('push subscribe signed out', '/api/push/subscribe', { body: {}, signedOut: true });
  await call('push empty subscription', '/api/push/subscribe', { body: {} });
  const invalid = [
    { endpoint: 'http://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' } },
    { endpoint: 'https://fcm.googleapis.com.evil.test/x', keys: { p256dh: 'p', auth: 'a' } },
    { endpoint: 'https://fcm.googleapis.com/x' },
    { endpoint: 123, keys: { p256dh: 'p', auth: 'a' } },
    { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 5, auth: 'a' } },
  ];
  for (const [index, body] of invalid.entries()) {
    const answer = await call(`push invalid subscription ${index + 1}`, '/api/push/subscribe', { body });
    assert.equal(answer.node.status, 400);
    assert.deepEqual(answer.node.body, { error: 'That subscription is not valid.' });
  }

  const nodeEndpoint = `https://fcm.googleapis.com/fcm/send/node-${tag}`;
  const rustEndpoint = `https://fcm.googleapis.com/fcm/send/rust-${tag}`;
  const valid = await bothJson('push subscribe', '/api/push/subscribe', {
    method: 'POST',
    nodeHeaders: jsonHeaders(nodeUser),
    rustHeaders: jsonHeaders(rustUser),
    nodeBody: JSON.stringify({ endpoint: nodeEndpoint, keys: { p256dh: 'node-p', auth: 'node-a' } }),
    rustBody: JSON.stringify({ endpoint: rustEndpoint, keys: { p256dh: 'rust-p', auth: 'rust-a' } }),
  });
  assert.deepEqual(valid.node.body, { ok: true });
  const nodeRows = await client.query('SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [nodeUser.id]);
  const rustRows = await client.query('SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [rustUser.id]);
  assert.equal(nodeRows.rowCount, 1);
  assert.equal(nodeRows.rows[0].endpoint, nodeEndpoint);
  assert.equal(nodeRows.rows[0].p256dh, 'node-p');
  assert.equal(nodeRows.rows[0].auth, 'node-a');
  assert.equal(rustRows.rowCount, 1);
  assert.equal(rustRows.rows[0].endpoint, rustEndpoint);
  assert.equal(rustRows.rows[0].p256dh, 'rust-p');
  assert.equal(rustRows.rows[0].auth, 'rust-a');
  const nodeRowId = nodeRows.rows[0].id;
  const rustRowId = rustRows.rows[0].id;

  const resub = await bothJson('push resubscribe', '/api/push/subscribe', {
    method: 'POST',
    nodeHeaders: jsonHeaders(nodeUser),
    rustHeaders: jsonHeaders(rustUser),
    nodeBody: JSON.stringify({ endpoint: nodeEndpoint, keys: { p256dh: 'node-p2', auth: 'node-a2' } }),
    rustBody: JSON.stringify({ endpoint: rustEndpoint, keys: { p256dh: 'rust-p2', auth: 'rust-a2' } }),
  });
  assert.deepEqual(resub.node.body, { ok: true });
  const nodeAfter = await client.query('SELECT id, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [nodeUser.id]);
  const rustAfter = await client.query('SELECT id, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [rustUser.id]);
  assert.equal(nodeAfter.rowCount, 1);
  assert.equal(nodeAfter.rows[0].id, nodeRowId);
  assert.equal(nodeAfter.rows[0].p256dh, 'node-p2');
  assert.equal(nodeAfter.rows[0].auth, 'node-a2');
  assert.equal(rustAfter.rowCount, 1);
  assert.equal(rustAfter.rows[0].id, rustRowId);
  assert.equal(rustAfter.rows[0].p256dh, 'rust-p2');
  assert.equal(rustAfter.rows[0].auth, 'rust-a2');

  const ownership = await bothJson('push endpoint owned by another user', '/api/push/subscribe', {
    method: 'POST',
    nodeHeaders: jsonHeaders(rustUser),
    rustHeaders: jsonHeaders(nodeUser),
    nodeBody: JSON.stringify({ endpoint: nodeEndpoint, keys: { p256dh: 'hijack', auth: 'hijack' } }),
    rustBody: JSON.stringify({ endpoint: rustEndpoint, keys: { p256dh: 'hijack', auth: 'hijack' } }),
  });
  assert.deepEqual(ownership.node.body, { ok: true });
  const nodeKept = await client.query('SELECT user_id, p256dh, auth FROM push_subscriptions WHERE endpoint = $1', [nodeEndpoint]);
  const rustKept = await client.query('SELECT user_id, p256dh, auth FROM push_subscriptions WHERE endpoint = $1', [rustEndpoint]);
  assert.deepEqual(nodeKept.rows[0], { user_id: nodeUser.id, p256dh: 'node-p2', auth: 'node-a2' });
  assert.deepEqual(rustKept.rows[0], { user_id: rustUser.id, p256dh: 'rust-p2', auth: 'rust-a2' });

  for (const [label, user] of [['node', nodeUser], ['rust', rustUser]]) {
    for (let i = 0; i < 9; i += 1) {
      await client.query(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
         VALUES ($1, $2, $3, 'p', 'a', $4)`,
        [crypto.randomUUID(), user.id, `https://fcm.googleapis.com/extra/${label}-${tag}-${i}`, createdAt],
      );
    }
  }
  const capAttempt = await call('push device cap', '/api/push/subscribe', {
    body: {
      endpoint: `https://fcm.googleapis.com/fcm/send/cap-${tag}`,
      keys: { p256dh: 'p', auth: 'a' },
    },
  });
  assert.equal(capAttempt.node.status, 400);
  assert.deepEqual(capAttempt.node.body, { error: 'Ten devices is the limit. Remove one first.' });

  await call('push unsubscribe empty', '/api/push/unsubscribe', { body: {} });
  await call('push unsubscribe signed out', '/api/push/unsubscribe', { body: {}, signedOut: true });
  const wrongUnsub = await bothJson('push unsubscribe other user', '/api/push/unsubscribe', {
    method: 'POST',
    nodeHeaders: jsonHeaders(rustUser),
    rustHeaders: jsonHeaders(nodeUser),
    nodeBody: JSON.stringify({ endpoint: nodeEndpoint }),
    rustBody: JSON.stringify({ endpoint: rustEndpoint }),
  });
  assert.deepEqual(wrongUnsub.node.body, { ok: true });
  const stillThere = await client.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', [nodeEndpoint]);
  assert.equal(stillThere.rowCount, 1);
  const unsub = await bothJson('push unsubscribe', '/api/push/unsubscribe', {
    method: 'POST',
    nodeHeaders: jsonHeaders(nodeUser),
    rustHeaders: jsonHeaders(rustUser),
    nodeBody: JSON.stringify({ endpoint: nodeEndpoint }),
    rustBody: JSON.stringify({ endpoint: rustEndpoint }),
  });
  assert.deepEqual(unsub.node.body, { ok: true });
  const nodeGone = await client.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', [nodeEndpoint]);
  const rustGone = await client.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', [rustEndpoint]);
  assert.equal(nodeGone.rowCount, 0);
  assert.equal(rustGone.rowCount, 0);

  // Ten subscribe attempts already counted for this address; the 11th more
  // reaches the 20-per-hour cap.
  let hit = null;
  for (let i = 1; i <= 20; i += 1) {
    const answer = await call(`push rate ${i}`, '/api/push/subscribe', { body: {} });
    if (answer.node.status === 429) {
      assert.deepEqual(answer.node.body, { error: 'Too many tries. Wait an hour.' });
      hit = i;
      break;
    }
    assert.equal(answer.node.status, 400);
  }
  assert.equal(hit, 11, 'push subscribe hourly cap triggers on the 21st attempt');
  console.log('ok  push subscription routes: Node and Rust match');

  const before = rtcRequests.length;
  const expectedRtc = {
    iceServers: [
      { urls: ['stun:edge.test'] },
      {
        urls: ['turn:cf.test:3478', 'turns:cf.test:5349'],
        username: 'cf-user',
        credential: 'cf-pass',
      },
    ],
    provider: 'cloudflare',
  };
  const rtcFirst = await bothJson('rtc-config Cloudflare TURN', '/api/rtc-config', {
    nodeHeaders: { cookie: nodeUser.cookie },
    rustHeaders: { cookie: rustUser.cookie },
  });
  assert.deepEqual(rtcFirst.node.body, expectedRtc);
  await bothJson('rtc-config Cloudflare cache', '/api/rtc-config', {
    nodeHeaders: { cookie: nodeUser.cookie },
    rustHeaders: { cookie: rustUser.cookie },
  });
  const newRequests = rtcRequests.slice(before);
  assert.equal(newRequests.length, 2, 'one Cloudflare TURN request per server, then cache hits');
  for (const entry of newRequests) {
    assert.equal(entry.method, 'POST');
    assert.equal(entry.path, '/v1/turn/keys/key%20one/credentials/generate-ice-servers');
    assert.equal(entry.auth, 'Bearer cf-token');
    assert.deepEqual(entry.body, { ttl: 7200 });
    assert.equal(entry.contentType, 'application/json');
  }
  console.log('ok  rtc-config Cloudflare TURN and cache: Node and Rust match');
}

async function compareRtcStatic(nodePort, rustPort, headers) {
  const before = rtcRequests.length;
  const expected = {
    iceServers: [
      { urls: ['stun:static.test'] },
      {
        urls: ['turn:static.test', 'turns:static.test'],
        username: 'static-user',
        credential: 'static-pass',
      },
    ],
    provider: 'turn',
  };
  const first = await bothJson('rtc-config static TURN fallback', '/api/rtc-config', {
    nodeHeaders: headers,
    rustHeaders: headers,
  });
  assert.deepEqual(first.node.body, expected);
  await bothJson('rtc-config static TURN cache', '/api/rtc-config', {
    nodeHeaders: headers,
    rustHeaders: headers,
  });
  const newRequests = rtcRequests.slice(before);
  assert.equal(newRequests.length, 2, 'failed Cloudflare TURN tries once per server before the static fallback');
  for (const entry of newRequests) {
    assert.equal(entry.path, '/v1/turn/keys/fail-key/credentials/generate-ice-servers');
    assert.equal(entry.auth, 'Bearer cf-token');
  }
  console.log('ok  rtc-config static TURN fallback: Node and Rust match');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function seedAccountWorkspace(cleanupUsernames, stamp, label) {
  const tag = crypto.randomBytes(3).toString('hex');
  const createdAt = Date.now();
  const makeUser = async (kind) => {
    const id = `rust-ds-${label}-${kind}-${stamp}-${tag}`;
    const username = `ds${label}${kind}${tag}${crypto.randomBytes(2).toString('hex')}`;
    const token = `ds-token-${label}-${kind}-${stamp}-${tag}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, plan)
       VALUES ($1, $2, $3, 'x', '#334455', '1234', 'online', $4, $5, TRUE, 'free')`,
      [id, username, `User ${kind}`, createdAt, `${username}@example.test`],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Workspace browser', $4)`,
      [token, id, createdAt, createdAt + 60_000],
    );
    return { id, username, cookie: `cove_session=${token}` };
  };
  const user = await makeUser('u');
  const peer = await makeUser('p');
  const pendingPeer = await makeUser('q');
  const outsider = await makeUser('o');
  const guildId = `rust-ds-guild-${label}-${stamp}-${tag}`;
  const textId = crypto.randomUUID();
  const voiceId = crypto.randomUUID();
  const hiddenId = crypto.randomUUID();
  const dmId = crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const pendingDmId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
     VALUES ($1, 'Workspace Guild', '#445566', $2, $3)`,
    [guildId, user.id, createdAt],
  );
  for (const member of [user, peer]) {
    await client.query(
      `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
       VALUES ($1, $2, 'member', $3)`,
      [guildId, member.id, createdAt],
    );
  }
  for (const [id, name, type, position] of [
    [textId, 'general', 'text', 0],
    [voiceId, 'voice', 'voice', 1],
    [hiddenId, 'secret', 'text', 2],
  ]) {
    await client.query(
      `INSERT INTO channels (id, guild_id, name, type, position, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, guildId, name, type, position, createdAt],
    );
  }
  await client.query(
    `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
     VALUES ($1, 'member', 0, 128)`,
    [hiddenId],
  );
  const addDm = async (id, kind, state, name = null, members = [user, peer]) => {
    if (kind === 'direct') {
      await client.query(
        `INSERT INTO dms (id, user_a, user_b, is_group, name, created_at, request_state, requested_by, requested_at)
         VALUES ($1, $2, $3, FALSE, NULL, $4, $5, $6, $7)`,
        [id, user.id, members[1].id, createdAt, state, state === 'pending' ? user.id : null, state === 'pending' ? createdAt : null],
      );
    } else {
      await client.query(
        `INSERT INTO dms (id, user_a, user_b, is_group, name, created_at, request_state)
         VALUES ($1, NULL, NULL, TRUE, $2, $3, 'accepted')`,
        [id, name, createdAt],
      );
    }
    for (const member of members) {
      await client.query(
        `INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3)`,
        [id, member.id, createdAt],
      );
    }
  };
  await addDm(dmId, 'direct', 'accepted', null, [user, peer]);
  await addDm(pendingDmId, 'direct', 'pending', null, [user, pendingPeer]);
  await addDm(groupId, 'group', 'accepted', 'Planning', [user, peer]);
  return { user, peer, pendingPeer, outsider, guildId, textId, voiceId, hiddenId, dmId, groupId, pendingDmId };
}

async function compareDraftsScheduledFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const node = await seedAccountWorkspace(cleanupUsernames, stamp, 'n');
  const rust = await seedAccountWorkspace(cleanupUsernames, stamp, 'r');
  const encodeBody = (value) => {
    if (value === undefined) return undefined;
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
  const req = async (label, options = {}) => {
    const {
      method = 'GET',
      pathname,
      nodePath = pathname,
      rustPath = pathname,
      nodeBody,
      rustBody = nodeBody,
      signedOut = false,
      nodeCookie = node.user.cookie,
      rustCookie = rust.user.cookie,
    } = options;
    const [n, r] = await Promise.all([
      requestApi(nodePort, nodePath, {
        method,
        headers: {
          ...(signedOut ? {} : { cookie: nodeCookie }),
          ...(nodeBody === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(nodeBody === undefined ? {} : { body: encodeBody(nodeBody) }),
      }),
      requestApi(rustPort, rustPath, {
        method,
        headers: {
          ...(signedOut ? {} : { cookie: rustCookie }),
          ...(rustBody === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(rustBody === undefined ? {} : { body: encodeBody(rustBody) }),
      }),
    ]);
    assert.equal(
      r.status,
      n.status,
      `${label}: Rust status ${r.status} does not match Node ${n.status} (Node ${JSON.stringify(n.body)}, Rust ${JSON.stringify(r.body)})`,
    );
    assert.deepEqual(
      pickHeaders(r.headers, API_SECURITY_HEADERS),
      pickHeaders(n.headers, API_SECURITY_HEADERS),
      `${label}: Rust JSON headers differ from Node`,
    );
    console.log(`ok  ${label}: Node and Rust match (status ${n.status})`);
    return { node: n, rust: r };
  };
  const same = (label, answer, normalize = (body) => body) => {
    assert.deepEqual(normalize(answer.rust.body), normalize(answer.node.body), `${label}: Rust JSON differs from Node`);
  };
  const normDraftSaved = (body) => ({
    ...body,
    updatedAt: typeof body.updatedAt === 'number' ? 'number' : body.updatedAt,
  });
  const normDrafts = (body) => ({
    drafts: (body.drafts ?? [])
      .map((draft) => ({
        scope: String(draft.scope).split(':')[0],
        content: draft.content,
        updatedAt: typeof draft.updatedAt === 'number' ? 'number' : draft.updatedAt,
      }))
      .sort((left, right) => left.scope.localeCompare(right.scope)),
  });
  const normScheduled = (entry) => ({
    idIsUuid: typeof entry.id === 'string' && UUID_RE.test(entry.id),
    targetIdIsUuid: typeof entry.targetId === 'string' && UUID_RE.test(entry.targetId),
    scope: entry.scope,
    content: entry.content,
    sendAt: entry.sendAt,
    channelName: entry.channelName ?? null,
    guildName: entry.guildName ?? null,
    dmName: entry.dmName ?? null,
    createdAtIsNumber: typeof entry.createdAt === 'number',
  });
  const expectScheduled = (label, answer, expected) => {
    for (const [side, workspace, body] of [
      ['Node', node, answer.node.body.scheduled],
      ['Rust', rust, answer.rust.body.scheduled],
    ]) {
      assert.ok(body, `${label}: ${side} has no scheduled entry`);
      assert.match(body.id, UUID_RE, `${label}: ${side} scheduled id`);
      assert.equal(body.scope, expected.scope, `${label}: ${side} scope`);
      assert.equal(body.targetId, workspace[expected.targetKey], `${label}: ${side} targetId`);
      assert.equal(body.content, expected.content, `${label}: ${side} content`);
      assert.equal(body.sendAt, expected.sendAt, `${label}: ${side} sendAt`);
      assert.equal(body.channelName ?? null, expected.channelName ?? null, `${label}: ${side} channelName`);
      assert.equal(body.guildName ?? null, expected.guildName ?? null, `${label}: ${side} guildName`);
      assert.equal(body.dmName ?? null, expected.dmName ?? null, `${label}: ${side} dmName`);
      assert.equal(typeof body.createdAt, 'number', `${label}: ${side} createdAt`);
    }
    assert.deepEqual(
      normScheduled(answer.rust.body.scheduled),
      normScheduled(answer.node.body.scheduled),
      `${label}: Rust scheduled entry differs from Node`,
    );
    return { nodeId: answer.node.body.scheduled.id, rustId: answer.rust.body.scheduled.id };
  };
  const channelBody = (scope, extra = {}) => ({
    scope: `${scope}:${node.textId}`,
    ...extra,
  });
  const rustChannelBody = (scope, extra = {}) => ({
    scope: `${scope}:${rust.textId}`,
    ...extra,
  });
  const now = Date.now();
  const sendAt = now + 2 * 60 * 60 * 1000;

  // Drafts: authentication, validation, save, list, blank delete, limits and
  // database rows.
  await req('drafts signed out GET', { pathname: '/api/drafts', signedOut: true });
  await req('drafts signed out PUT', {
    pathname: '/api/drafts',
    method: 'PUT',
    signedOut: true,
    nodeBody: channelBody('channel', { content: 'x' }),
    rustBody: rustChannelBody('channel', { content: 'x' }),
  });
  const emptyDrafts = await req('drafts initially empty', { pathname: '/api/drafts' });
  same('drafts initially empty', emptyDrafts);
  for (const [index, body] of [
    [{ content: 'x' }, { content: 'x' }],
    [{ scope: 'channel:short', content: 'x' }, { scope: 'channel:short', content: 'x' }],
    [{ scope: 'channel:bad_name1', content: 'x' }, { scope: 'channel:bad_name1', content: 'x' }],
    [{ scope: 'server:12345678', content: 'x' }, { scope: 'server:12345678', content: 'x' }],
    [{ scope: 12345678, content: 'x' }, { scope: 12345678, content: 'x' }],
    [[1, 2], [1, 2]],
  ].entries()) {
    const answer = await req(`draft invalid scope ${index + 1}`, {
      pathname: '/api/drafts',
      method: 'PUT',
      nodeBody: body[0],
      rustBody: body[1],
    });
    assert.equal(answer.node.status, 400);
    assert.deepEqual(answer.node.body, { error: 'That draft is not valid.' });
  }
  const rawDraft = '  hello\nworld  ';
  const draftSave = await req('draft save channel', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeBody: channelBody('channel', { content: rawDraft }),
    rustBody: rustChannelBody('channel', { content: rawDraft }),
  });
  assert.equal(draftSave.node.status, 200);
  assert.equal(draftSave.node.body.ok, true);
  assert.equal(draftSave.node.body.saved, true);
  assert.equal(typeof draftSave.node.body.updatedAt, 'number');
  same('draft save channel', draftSave, normDraftSaved);
  for (const [side, workspace, body] of [
    ['Node', node, draftSave.node.body],
    ['Rust', rust, draftSave.rust.body],
  ]) {
    const rows = await client.query('SELECT scope, content, updated_at FROM message_drafts WHERE user_id = $1', [workspace.user.id]);
    assert.equal(rows.rowCount, 1, `draft save channel ${side} row count`);
    assert.equal(rows.rows[0].scope, `channel:${workspace.textId}`);
    assert.equal(rows.rows[0].content, rawDraft);
    assert.ok(
      Math.abs(Number(rows.rows[0].updated_at) - body.updatedAt) < 100,
      `draft save channel ${side}: row updated_at is close to the returned updatedAt`,
    );
  }
  const dmDraft = await req('draft save DM', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeBody: { scope: `dm:${node.dmId}`, content: 'Direct draft' },
    rustBody: { scope: `dm:${rust.dmId}`, content: 'Direct draft' },
  });
  assert.equal(dmDraft.node.status, 200);
  same('draft save DM', dmDraft, normDraftSaved);
  const pendingDraft = await req('draft save pending DM', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeBody: { scope: `dm:${node.pendingDmId}`, content: 'Pending draft' },
    rustBody: { scope: `dm:${rust.pendingDmId}`, content: 'Pending draft' },
  });
  assert.equal(pendingDraft.node.status, 200);
  same('draft save pending DM', pendingDraft, normDraftSaved);
  const draftList = await req('draft list', { pathname: '/api/drafts' });
  same('draft list', draftList, normDrafts);
  assert.equal(draftList.node.body.drafts.length, 3);
  const clearDraft = await req('draft blank deletes DM', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeBody: { scope: `dm:${node.dmId}`, content: ' \n\t ' },
    rustBody: { scope: `dm:${rust.dmId}`, content: ' \n\t ' },
  });
  same('draft blank deletes DM', clearDraft);
  assert.deepEqual(clearDraft.node.body, { ok: true, saved: false });
  const draftClearPending = await req('draft number content deletes pending DM', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeBody: { scope: `dm:${node.pendingDmId}`, content: 42 },
    rustBody: { scope: `dm:${rust.pendingDmId}`, content: 42 },
  });
  same('draft number content deletes pending DM', draftClearPending);
  for (const workspace of [node, rust]) {
    const rows = await client.query('SELECT scope FROM message_drafts WHERE user_id = $1', [workspace.user.id]);
    assert.deepEqual(rows.rows.map((row) => row.scope), [`channel:${workspace.textId}`]);
  }
  const longDraft = 'x'.repeat(4050);
  const draftLong = await req('draft long content caps at 4000', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeBody: channelBody('channel', { content: longDraft }),
    rustBody: rustChannelBody('channel', { content: longDraft }),
  });
  same('draft long content caps at 4000', draftLong, normDraftSaved);
  for (const workspace of [node, rust]) {
    const rows = await client.query('SELECT content FROM message_drafts WHERE user_id = $1 AND scope = $2', [
      workspace.user.id,
      `channel:${workspace.textId}`,
    ]);
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0].content.length, 4000);
    assert.equal(rows.rows[0].content, 'x'.repeat(4000));
  }
  for (const [label, nodeBodyValue, rustBodyValue, message] of [
    ['draft hidden channel', { scope: `channel:${node.hiddenId}`, content: 'x' }, { scope: `channel:${rust.hiddenId}`, content: 'x' }, 'Channel not found.'],
    ['draft voice channel is viewable', { scope: `channel:${node.voiceId}`, content: 'voice draft' }, { scope: `channel:${rust.voiceId}`, content: 'voice draft' }, null],
    ['draft missing channel', { scope: `channel:${crypto.randomUUID()}`, content: 'x' }, { scope: `channel:${crypto.randomUUID()}`, content: 'x' }, 'Channel not found.'],
    ['draft missing DM', { scope: `dm:${crypto.randomUUID()}`, content: 'x' }, { scope: `dm:${crypto.randomUUID()}`, content: 'x' }, 'Conversation not found.'],
  ]) {
    const answer = await req(label, {
      pathname: '/api/drafts',
      method: 'PUT',
      nodeBody: nodeBodyValue,
      rustBody: rustBodyValue,
    });
    if (message) {
      assert.equal(answer.node.status, 404);
      assert.deepEqual(answer.node.body, { error: message });
    } else {
      assert.equal(answer.node.status, 200);
      same(label, answer, normDraftSaved);
    }
  }
  const draftOutsider = await req('draft outsider user', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeCookie: node.outsider.cookie,
    rustCookie: rust.outsider.cookie,
    nodeBody: channelBody('channel', { content: 'x' }),
    rustBody: rustChannelBody('channel', { content: 'x' }),
  });
  assert.equal(draftOutsider.node.status, 404);
  assert.deepEqual(draftOutsider.node.body, { error: 'Channel not found.' });
  const draftOutsiderDm = await req('draft DM outsider user', {
    pathname: '/api/drafts',
    method: 'PUT',
    nodeCookie: node.outsider.cookie,
    rustCookie: rust.outsider.cookie,
    nodeBody: { scope: `dm:${node.dmId}`, content: 'x' },
    rustBody: { scope: `dm:${rust.dmId}`, content: 'x' },
  });
  assert.equal(draftOutsiderDm.node.status, 404);
  assert.deepEqual(draftOutsiderDm.node.body, { error: 'Conversation not found.' });

  // Scheduled messages: validation, channel/DM permissions, timeouts,
  // screening, mentions, persistence, list order and delete ownership.
  await req('scheduled signed out GET', { pathname: '/api/scheduled', signedOut: true });
  await req('scheduled signed out POST', {
    pathname: '/api/scheduled',
    method: 'POST',
    signedOut: true,
    nodeBody: { scope: 'channel', targetId: node.textId, content: 'x', sendAt },
    rustBody: { scope: 'channel', targetId: rust.textId, content: 'x', sendAt },
  });
  const emptyScheduled = await req('scheduled initially empty', { pathname: '/api/scheduled' });
  same('scheduled initially empty', emptyScheduled);
  const invalidScheduled = [
    [{}, {}, 'Pick a conversation.', 400],
    [{ scope: 'server', targetId: node.textId, content: 'x', sendAt }, { scope: 'server', targetId: rust.textId, content: 'x', sendAt }, 'Pick a conversation.', 400],
    [{ scope: 'dm', targetId: 'not-a-uuid', content: 'x', sendAt }, { scope: 'dm', targetId: 'not-a-uuid', content: 'x', sendAt }, 'Pick a conversation.', 400],
    [{ scope: 123, targetId: node.textId, content: 'x', sendAt }, { scope: 123, targetId: rust.textId, content: 'x', sendAt }, 'Pick a conversation.', 400],
    [{ scope: 'dm', content: 'x', sendAt }, { scope: 'dm', content: 'x', sendAt }, 'Pick a conversation.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: '  \n ', sendAt }, { scope: 'dm', targetId: rust.dmId, content: '  \n ', sendAt }, 'Write a message first.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: 42, sendAt }, { scope: 'dm', targetId: rust.dmId, content: 42, sendAt }, 'Write a message first.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: 'x' }, { scope: 'dm', targetId: rust.dmId, content: 'x' }, 'Pick a time between 1 second and 30 days from now.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: 'x', sendAt: 'abc' }, { scope: 'dm', targetId: rust.dmId, content: 'x', sendAt: 'abc' }, 'Pick a time between 1 second and 30 days from now.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: 'x', sendAt: null }, { scope: 'dm', targetId: rust.dmId, content: 'x', sendAt: null }, 'Pick a time between 1 second and 30 days from now.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: 'x', sendAt: Date.now() + 100 }, { scope: 'dm', targetId: rust.dmId, content: 'x', sendAt: Date.now() + 100 }, 'Pick a time between 1 second and 30 days from now.', 400],
    [{ scope: 'dm', targetId: node.dmId, content: 'x', sendAt: Date.now() + 32 * 24 * 60 * 60 * 1000 }, { scope: 'dm', targetId: rust.dmId, content: 'x', sendAt: Date.now() + 32 * 24 * 60 * 60 * 1000 }, 'Pick a time between 1 second and 30 days from now.', 400],
  ];
  for (const [index, entry] of invalidScheduled.entries()) {
    const [nodeBodyValue, rustBodyValue, message, status] = entry;
    const answer = await req(`scheduled invalid ${index + 1}`, {
      pathname: '/api/scheduled',
      method: 'POST',
      nodeBody: nodeBodyValue,
      rustBody: rustBodyValue,
    });
    assert.equal(answer.node.status, status);
    assert.deepEqual(answer.node.body, { error: message });
  }
  const postScheduled = (label, bodyForNode, bodyForRust, options = {}) =>
    req(label, {
      pathname: '/api/scheduled',
      method: 'POST',
      nodeBody: bodyForNode,
      rustBody: bodyForRust,
      ...options,
    });
  const voiceSchedule = await postScheduled(
    'scheduled voice channel',
    { scope: 'channel', targetId: node.voiceId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.voiceId, content: 'x', sendAt },
  );
  assert.deepEqual(voiceSchedule.node.body, { error: 'Channel not found.' });
  const hiddenSchedule = await postScheduled(
    'scheduled hidden channel',
    { scope: 'channel', targetId: node.hiddenId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.hiddenId, content: 'x', sendAt },
  );
  assert.deepEqual(hiddenSchedule.node.body, { error: 'Channel not found.' });
  const outsiderSchedule = await postScheduled(
    'scheduled outsider channel',
    { scope: 'channel', targetId: node.textId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'x', sendAt },
    { nodeCookie: node.outsider.cookie, rustCookie: rust.outsider.cookie },
  );
  assert.deepEqual(outsiderSchedule.node.body, { error: 'Channel not found.' });

  for (const workspace of [node, rust]) {
    await client.query(
      `INSERT INTO channel_overrides (channel_id, role_id, allow, deny) VALUES ($1, 'member', 0, 1)`,
      [workspace.textId],
    );
  }
  const deniedSend = await postScheduled(
    'scheduled channel send denied',
    { scope: 'channel', targetId: node.textId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'x', sendAt },
  );
  assert.deepEqual(deniedSend.node.body, { error: 'You cannot send messages there.' });
  for (const workspace of [node, rust]) {
    await client.query('DELETE FROM channel_overrides WHERE channel_id = $1', [workspace.textId]);
    await client.query(
      `INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
       VALUES ($1, $2, $3, NULL, $4)`,
      [workspace.guildId, workspace.user.id, Date.now() + 10 * 60 * 1000, Date.now()],
    );
  }
  const timedOut = await postScheduled(
    'scheduled timed out',
    { scope: 'channel', targetId: node.textId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'x', sendAt },
  );
  assert.deepEqual(timedOut.node.body, { error: 'You are timed out in this server.' });
  for (const workspace of [node, rust]) {
    await client.query('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [workspace.guildId, workspace.user.id]);
    await client.query('UPDATE guilds SET screening_enabled = TRUE WHERE id = $1', [workspace.guildId]);
  }
  const screened = await postScheduled(
    'scheduled screening pending',
    { scope: 'channel', targetId: node.textId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'x', sendAt },
  );
  assert.deepEqual(screened.node.body, { error: 'Accept the server rules before scheduling messages.' });
  for (const workspace of [node, rust]) {
    await client.query(
      'INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at) VALUES ($1, $2, $3)',
      [workspace.guildId, workspace.user.id, Date.now()],
    );
  }
  const accepted = await postScheduled(
    'scheduled screening accepted',
    { scope: 'channel', targetId: node.textId, content: 'accepted rule', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'accepted rule', sendAt },
  );
  assert.equal(accepted.node.status, 201);
  assert.equal(accepted.rust.status, 201);
  assert.deepEqual(normScheduled(accepted.rust.body.scheduled), normScheduled(accepted.node.body.scheduled));
  await req('scheduled delete accepted', {
    method: 'DELETE',
    nodePath: `/api/scheduled/${accepted.node.body.scheduled.id}`,
    rustPath: `/api/scheduled/${accepted.rust.body.scheduled.id}`,
  });
  for (const workspace of [node, rust]) {
    await client.query("UPDATE guild_members SET pending_review = TRUE WHERE guild_id = $1 AND user_id = $2", [workspace.guildId, workspace.user.id]);
  }
  const review = await postScheduled(
    'scheduled review pending',
    { scope: 'channel', targetId: node.textId, content: 'x', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'x', sendAt },
  );
  assert.deepEqual(review.node.body, { error: 'Accept the server rules before scheduling messages.' });
  for (const workspace of [node, rust]) {
    await client.query('UPDATE guild_members SET pending_review = FALSE WHERE guild_id = $1 AND user_id = $2', [workspace.guildId, workspace.user.id]);
    await client.query('UPDATE guilds SET screening_enabled = FALSE WHERE id = $1', [workspace.guildId]);
  }
  const mentionDenied = await postScheduled(
    'scheduled mention everyone denied',
    { scope: 'channel', targetId: node.textId, content: 'Hello @everyone', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'Hello @everyone', sendAt },
  );
  assert.deepEqual(mentionDenied.node.body, { error: 'You cannot ping everyone in this server.' });
  for (const workspace of [node, rust]) {
    await client.query("UPDATE guild_members SET role = 'admin' WHERE guild_id = $1 AND user_id = $2", [workspace.guildId, workspace.user.id]);
  }
  const mentionAllowed = await postScheduled(
    'scheduled mention everyone allowed for admin',
    { scope: 'channel', targetId: node.textId, content: 'Ping @everyone', sendAt },
    { scope: 'channel', targetId: rust.textId, content: 'Ping @everyone', sendAt },
  );
  assert.equal(mentionAllowed.node.status, 201);
  assert.deepEqual(normScheduled(mentionAllowed.rust.body.scheduled), normScheduled(mentionAllowed.node.body.scheduled));
  await req('scheduled delete mention', {
    method: 'DELETE',
    nodePath: `/api/scheduled/${mentionAllowed.node.body.scheduled.id}`,
    rustPath: `/api/scheduled/${mentionAllowed.rust.body.scheduled.id}`,
  });
  for (const workspace of [node, rust]) {
    await client.query("UPDATE guild_members SET role = 'member' WHERE guild_id = $1 AND user_id = $2", [workspace.guildId, workspace.user.id]);
  }

  const pendingDm = await postScheduled(
    'scheduled pending DM',
    { scope: 'dm', targetId: node.pendingDmId, content: 'x', sendAt },
    { scope: 'dm', targetId: rust.pendingDmId, content: 'x', sendAt },
  );
  assert.deepEqual(pendingDm.node.body, { error: 'Wait for them to accept your message request.' });
  for (const workspace of [node, rust]) {
    await client.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)', [workspace.peer.id, workspace.user.id, Date.now()]);
  }
  const blockedDm = await postScheduled(
    'scheduled blocked DM',
    { scope: 'dm', targetId: node.dmId, content: 'x', sendAt },
    { scope: 'dm', targetId: rust.dmId, content: 'x', sendAt },
  );
  assert.deepEqual(blockedDm.node.body, { error: 'You cannot message this person.' });
  for (const workspace of [node, rust]) {
    await client.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [workspace.peer.id, workspace.user.id]);
  }
  const dmT1 = now + 3 * 60 * 60 * 1000;
  const dmSchedule = await postScheduled(
    'scheduled accepted DM',
    { scope: 'dm', targetId: node.dmId, content: '  DM note  ', sendAt: dmT1 },
    { scope: 'dm', targetId: rust.dmId, content: '  DM note  ', sendAt: dmT1 },
  );
  assert.equal(dmSchedule.node.status, 201);
  const dmIds = expectScheduled('scheduled accepted DM', dmSchedule, {
    scope: 'dm',
    targetKey: 'dmId',
    content: 'DM note',
    sendAt: dmT1,
    dmName: null,
  });
  const groupT2 = now + 4 * 60 * 60 * 1000;
  const groupSchedule = await postScheduled(
    'scheduled group DM',
    { scope: 'dm', targetId: node.groupId, content: 'Group note', sendAt: groupT2 },
    { scope: 'dm', targetId: rust.groupId, content: 'Group note', sendAt: groupT2 },
  );
  assert.equal(groupSchedule.node.status, 201);
  const groupIds = expectScheduled('scheduled group DM', groupSchedule, {
    scope: 'dm',
    targetKey: 'groupId',
    content: 'Group note',
    sendAt: groupT2,
    dmName: 'Planning',
  });
  const channelT3 = now + 5 * 60 * 60 * 1000;
  const channelSchedule = await postScheduled(
    'scheduled text channel',
    { scope: 'channel', targetId: node.textId, content: '  Plan\n\tnow\u0000  ', sendAt: channelT3 },
    { scope: 'channel', targetId: rust.textId, content: '  Plan\n\tnow\u0000  ', sendAt: channelT3 },
  );
  assert.equal(channelSchedule.node.status, 201);
  const channelIds = expectScheduled('scheduled text channel', channelSchedule, {
    scope: 'channel',
    targetKey: 'textId',
    content: 'Plan\n\tnow',
    sendAt: channelT3,
    channelName: 'general',
    guildName: 'Workspace Guild',
  });
  for (const [side, workspace, ids] of [
    ['Node', node, [dmIds.nodeId, groupIds.nodeId, channelIds.nodeId]],
    ['Rust', rust, [dmIds.rustId, groupIds.rustId, channelIds.rustId]],
  ]) {
    const rows = await client.query(
      'SELECT scope, target_id, content, send_at, created_at FROM scheduled_messages WHERE user_id = $1 ORDER BY send_at ASC',
      [workspace.user.id],
    );
    assert.equal(rows.rowCount, 3, `scheduled rows ${side}`);
    assert.equal(rows.rows[0].scope, 'dm');
    assert.equal(rows.rows[0].content, 'DM note');
    assert.equal(Number(rows.rows[0].send_at), dmT1);
    assert.equal(rows.rows[1].scope, 'dm');
    assert.equal(rows.rows[1].content, 'Group note');
    assert.equal(rows.rows[2].scope, 'channel');
    assert.equal(rows.rows[2].content, 'Plan\n\tnow');
    const idsInDb = await client.query('SELECT id FROM scheduled_messages WHERE id = ANY($1::text[])', [ids]);
    assert.equal(idsInDb.rowCount, 3, `scheduled ids ${side}`);
  }
  const scheduledList = await req('scheduled list order', { pathname: '/api/scheduled' });
  assert.equal(scheduledList.node.status, 200);
  assert.equal(scheduledList.node.body.scheduled.length, 3);
  assert.deepEqual(
    scheduledList.rust.body.scheduled.map(normScheduled),
    scheduledList.node.body.scheduled.map(normScheduled),
    'scheduled list: Rust order or shape differs from Node',
  );
  assert.deepEqual(
    scheduledList.node.body.scheduled.map((entry) => entry.sendAt),
    [dmT1, groupT2, channelT3],
  );
  await req('scheduled delete signed out', {
    method: 'DELETE',
    nodePath: `/api/scheduled/${channelIds.nodeId}`,
    rustPath: `/api/scheduled/${channelIds.rustId}`,
    signedOut: true,
  });
  const wrongDelete = await req('scheduled delete other user', {
    method: 'DELETE',
    nodePath: `/api/scheduled/${channelIds.nodeId}`,
    rustPath: `/api/scheduled/${channelIds.rustId}`,
    nodeCookie: node.outsider.cookie,
    rustCookie: rust.outsider.cookie,
  });
  assert.equal(wrongDelete.node.status, 404);
  assert.deepEqual(wrongDelete.node.body, { error: 'That scheduled message is gone.' });
  for (const [nodeId, rustId] of [
    [dmIds.nodeId, dmIds.rustId],
    [groupIds.nodeId, groupIds.rustId],
    [channelIds.nodeId, channelIds.rustId],
  ]) {
    const answer = await req('scheduled delete', {
      method: 'DELETE',
      nodePath: `/api/scheduled/${nodeId}`,
      rustPath: `/api/scheduled/${rustId}`,
    });
    assert.equal(answer.node.status, 200);
    assert.deepEqual(answer.node.body, { ok: true });
    const again = await req('scheduled delete again', {
      method: 'DELETE',
      nodePath: `/api/scheduled/${nodeId}`,
      rustPath: `/api/scheduled/${rustId}`,
    });
    assert.equal(again.node.status, 404);
    assert.deepEqual(again.node.body, { error: 'That scheduled message is gone.' });
  }
  const afterDelete = await req('scheduled list empty after delete', { pathname: '/api/scheduled' });
  same('scheduled list empty after delete', afterDelete);
  console.log('ok  drafts and scheduled message routes: Node and Rust match');
}

function normalizerFor(ws) {
  return (value) => {
    const known = ws.known;
    const walk = (entry) => {
      if (typeof entry === 'string') {
        if (known[entry] !== undefined) return known[entry];
        if (UUID_RE.test(entry)) return '<uuid>';
        return entry;
      }
      if (Array.isArray(entry)) return entry.map(walk);
      if (entry && typeof entry === 'object') {
        const out = {};
        for (const [key, val] of Object.entries(entry)) {
          if (key === 'inviteCode' && typeof val === 'string') out[key] = '<invite>';
          else out[key] = walk(val);
        }
        return out;
      }
      return entry;
    };
    return walk(value);
  };
}

async function compareSides(label, method, nodePath, rustPath, options = {}) {
  const {
    nodeHeaders = {},
    rustHeaders = {},
    body,
    nodeBody,
    rustBody,
    normalize = (value) => value,
    headersCheck = true,
  } = options;
  const hasBody = body !== undefined || nodeBody !== undefined || rustBody !== undefined;
  const encode = (value) => (value === undefined ? undefined : JSON.stringify(value));
  const headersFor = (headers) => ({
    ...headers,
    ...(hasBody ? { 'content-type': 'application/json' } : {}),
  });
  const [nodeAnswer, rustAnswer] = await Promise.all([
    requestApi(nodePortGlobal, nodePath, {
      method,
      headers: headersFor(nodeHeaders),
      body: encode(nodeBody !== undefined ? nodeBody : body),
    }),
    requestApi(rustPortGlobal, rustPath, {
      method,
      headers: headersFor(rustHeaders),
      body: encode(rustBody !== undefined ? rustBody : body),
    }),
  ]);
  assert.equal(
    rustAnswer.status,
    nodeAnswer.status,
    `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status} (Node ${JSON.stringify(nodeAnswer.body)}, Rust ${JSON.stringify(rustAnswer.body)})`,
  );
  if (headersCheck) {
    assert.deepEqual(
      pickHeaders(rustAnswer.headers, API_SECURITY_HEADERS),
      pickHeaders(nodeAnswer.headers, API_SECURITY_HEADERS),
      `${label}: Rust JSON headers differ from Node`,
    );
  }
  assert.deepEqual(
    normalize(rustAnswer.body, 'rust'),
    normalize(nodeAnswer.body, 'node'),
    `${label}: Rust JSON differs from Node`,
  );
  console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
  return { node: nodeAnswer, rust: rustAnswer };
}

async function seedGuildWorkspace(cleanupUsernames, stamp, label) {
  const tag = crypto.randomBytes(3).toString('hex');
  const createdAt = Date.now();
  const makeUser = async (kind, bot = false) => {
    const suffix = crypto.randomBytes(2).toString('hex');
    const username = `gf${label}${kind}${tag}${suffix}`;
    const id = crypto.randomUUID();
    const token = `gf-token-${label}-${kind}-${stamp}-${tag}-${suffix}`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, plan, is_bot)
       VALUES ($1, $2, $3, 'x', '#334455', '1234', 'online', $4, $5, TRUE, 'free', $6)`,
      [id, username, `User ${kind}`, createdAt, `${username}@example.test`, bot],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Guild browser', $4)`,
      [token, id, createdAt, createdAt + 60_000],
    );
    return { id, username, cookie: `cove_session=${token}` };
  };
  const owner = await makeUser('o');
  const member = await makeUser('m');
  const admin = await makeUser('a');
  const bot = await makeUser('b', true);
  const outsider = await makeUser('x');
  const guildId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guilds
       (id, name, icon_color, owner_id, created_at, screening_enabled, welcome_message)
     VALUES ($1, 'Guild Workspace', '#445566', $2, $3, TRUE, 'Welcome here')`,
    [guildId, owner.id, createdAt],
  );
  for (const [who, role, offset] of [
    [owner, 'owner', 0],
    [member, 'member', 1],
    [admin, 'admin', 2],
    [bot, 'member', 3],
  ]) {
    await client.query(
      `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
       VALUES ($1, $2, $3, $4)`,
      [guildId, who.id, role, createdAt + offset],
    );
  }
  const categoryTextId = crypto.randomUUID();
  const categoryOtherId = crypto.randomUUID();
  await client.query(
    `INSERT INTO channel_categories (id, guild_id, name, position, created_at)
     VALUES ($1, $2, 'Text', 1, $3), ($4, $5, 'Other', 2, $6)`,
    [categoryTextId, guildId, createdAt, categoryOtherId, guildId, createdAt],
  );
  const channel = async (name, type, position, extras = {}) => {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO channels
         (id, guild_id, name, type, topic, position, category_id, forum_tags, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        guildId,
        name,
        type,
        extras.topic ?? '',
        position,
        extras.categoryId ?? null,
        extras.tags ?? [],
        createdAt,
      ],
    );
    return id;
  };
  const welcomeId = await channel('welcome', 'text', 0, {
    topic: 'New members appear here. Say hello.',
  });
  const generalId = await channel('general', 'text', 1, { categoryId: categoryTextId });
  const voiceId = await channel('voice', 'voice', 2);
  const forumId = await channel('forum', 'forum', 3, { tags: ['Help', 'News'] });
  const hiddenId = await channel('hidden', 'text', 4);
  await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [
    welcomeId,
    guildId,
  ]);
  await client.query(
    `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
     VALUES ($1, 'member', 0, 128)`,
    [hiddenId],
  );
  const roleId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guild_roles
       (id, guild_id, name, color, permissions, position, hoist, created_at)
     VALUES ($1, $2, 'Mods', '#abc123', 5, 110, TRUE, $3)`,
    [roleId, guildId, createdAt],
  );
  await client.query(
    'INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)',
    [guildId, member.id, roleId],
  );
  const inviteCode = crypto.randomBytes(8).toString('hex');
  await client.query(
    'INSERT INTO invites (code, guild_id, created_by, created_at) VALUES ($1, $2, $3, $4)',
    [inviteCode, guildId, owner.id, createdAt],
  );
  const media = async (kind) => {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO media (id, owner_id, kind, mime, size, created_at)
       VALUES ($1, $2, $3, 'image/png', 10, $4)`,
      [id, owner.id, kind, createdAt],
    );
    return id;
  };
  const emojiMediaId = await media('emoji');
  const stickerMediaId = await media('sticker');
  const soundMediaId = await media('sound');
  const iconMediaId = await media('icon');
  const bannerMediaId = await media('server-banner');
  const wrongBannerMediaId = await media('banner');
  const otherIconMediaId = await media('icon');
  const emojiId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
     VALUES ($1, $2, 'wave', $3, $4, $5, 0)`,
    [emojiId, guildId, emojiMediaId, owner.id, createdAt],
  );
  const stickerId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guild_stickers
       (id, guild_id, name, description, media_id, created_by, created_at, position)
     VALUES ($1, $2, 'party', 'Confetti', $3, $4, $5, 0)`,
    [stickerId, guildId, stickerMediaId, owner.id, createdAt],
  );
  const soundId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guild_sounds (id, guild_id, name, media_id, created_by, created_at, position)
     VALUES ($1, $2, 'ding', $3, $4, $5, 0)`,
    [soundId, guildId, soundMediaId, owner.id, createdAt],
  );
  const eventId = crypto.randomUUID();
  await client.query(
    `INSERT INTO guild_events
       (id, guild_id, channel_id, created_by, title, description, location,
        starts_at, ends_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'Game night', '', '', 1000, 2000, 1000, 1000)`,
    [eventId, guildId, voiceId, owner.id],
  );
  const known = {};
  const mark = (id, name) => {
    if (id) known[id] = name;
  };
  mark(guildId, '<guild>');
  mark(owner.id, '<owner>');
  mark(member.id, '<member>');
  mark(admin.id, '<admin>');
  mark(bot.id, '<bot>');
  mark(outsider.id, '<outsider>');
  for (const [name, user] of [
    ['owner', owner],
    ['member', member],
    ['admin', admin],
    ['bot', bot],
    ['outsider', outsider],
  ]) {
    mark(user.username, `<username-${name}>`);
  }
  mark(welcomeId, '<channel-welcome>');
  mark(generalId, '<channel-general>');
  mark(voiceId, '<channel-voice>');
  mark(forumId, '<channel-forum>');
  mark(hiddenId, '<channel-hidden>');
  mark(categoryTextId, '<category-text>');
  mark(categoryOtherId, '<category-other>');
  mark(roleId, '<role-mods>');
  mark(emojiId, '<emoji>');
  mark(stickerId, '<sticker>');
  mark(soundId, '<sound>');
  mark(iconMediaId, '<media-icon>');
  mark(bannerMediaId, '<media-banner>');
  for (const [id, url] of [
    [emojiMediaId, '<url-emoji>'],
    [stickerMediaId, '<url-sticker>'],
    [soundMediaId, '<url-sound>'],
    [iconMediaId, '<url-icon>'],
    [bannerMediaId, '<url-banner>'],
  ]) {
    known[`/api/media/${id}`] = url;
  }
  const ws = {
    owner,
    member,
    admin,
    bot,
    outsider,
    guildId,
    inviteCode,
    welcomeId,
    generalId,
    voiceId,
    forumId,
    hiddenId,
    categoryTextId,
    categoryOtherId,
    roleId,
    emojiId,
    stickerId,
    soundId,
    iconMediaId,
    bannerMediaId,
    wrongBannerMediaId,
    otherIconMediaId,
    eventId,
    known,
    newGuildId: null,
  };
  ws.normalize = normalizerFor(ws);
  return ws;
}

async function guildAuditRows(guildId) {
  const rows = await client.query(
    `SELECT action, target_name, note FROM guild_audit WHERE guild_id = $1
      ORDER BY action, COALESCE(target_name, ''), COALESCE(note, '')`,
    [guildId],
  );
  return rows.rows.map((row) => [row.action, row.target_name, row.note]);
}

const FLOW_TIMESTAMP_KEYS = new Set([
  'createdAt',
  'editedAt',
  'pinnedAt',
  'expiresAt',
  'forumPinnedAt',
  'timeoutUntil',
  'lastSeenAt',
  'savedAt',
  'lastReadAt',
  'requestedAt',
  'lastActivityAt',
  'at',
  'readAt',
  'joinedAt',
  'updatedAt',
  'acceptedAt',
  'decidedAt',
  'suspendedAt',
  'suspendedUntil',
  'lastUsedAt',
]);

function flowLabel(ws, id) {
  for (const [key, label] of Object.entries(ws.known)) {
    if (key === id) return label;
  }
  return id;
}

function withFlowValues(ws, value) {
  const normalized = ws.normalize(value);
  const walk = (entry, key) => {
    if (Array.isArray(entry)) return entry.map((item) => walk(item, ''));
    if (entry && typeof entry === 'object') {
      const out = {};
      for (const [entryKey, entryValue] of Object.entries(entry)) {
        if (
          (entryKey === 'code' || entryKey === 'inviteCode') &&
          typeof entryValue === 'string' &&
          /^[0-9a-f]{16}$/i.test(entryValue)
        ) {
          out[entryKey] = '<invite>';
        } else {
          out[entryKey] = walk(entryValue, entryKey);
        }
      }
      return out;
    }
    if (typeof entry === 'number' && FLOW_TIMESTAMP_KEYS.has(key)) return '<timestamp>';
    return entry;
  };
  return walk(normalized, '');
}

async function compareInviteFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'in');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'ir');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false } = options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: (value, side) => withFlowValues(wsFor(side), value),
      },
    );
  };
  const sharePath = (ws) => `/api/guilds/${ws.guildId}/invite`;
  const limitedPath = (ws) => `/api/guilds/${ws.guildId}/invites`;
  const invitePath = (ws) => `/api/invites/${ws.liveCode}`;

  await call('invite share signed out', 'POST', sharePath, { signedOut: true, body: {} });
  const shared = await call('invite share existing', 'POST', sharePath, {
    who: 'member',
    body: {},
  });
  assert.equal(shared.node.body.code, nodeWs.inviteCode);
  assert.equal(shared.rust.body.code, rustWs.inviteCode);
  await call('invite share outsider', 'POST', sharePath, { who: 'outsider', body: {} });
  await call('invite rotate member forbidden', 'POST', sharePath, {
    who: 'member',
    body: { rotate: true },
  });
  const rotated = await call('invite rotate owner', 'POST', sharePath, {
    body: { rotate: true },
  });
  for (const [side, ws, code] of [
    ['Node', nodeWs, rotated.node.body.code],
    ['Rust', rustWs, rotated.rust.body.code],
  ]) {
    assert.match(code, /^[0-9a-f]{16}$/, `${side} rotated invite code`);
    ws.oldCode = ws.inviteCode;
    ws.liveCode = code;
  }
  await call('invite preview old code', 'GET', (ws) => `/api/invites/${ws.oldCode}`, {
    who: 'outsider',
  });
  const preview = await call('invite preview live', 'GET', invitePath, { who: 'outsider' });
  for (const [side, body] of [
    ['Node', preview.node.body],
    ['Rust', preview.rust.body],
  ]) {
    assert.equal(body.guild.memberCount, 4, `${side} invite member count`);
    assert.equal(body.alreadyMember, false, `${side} invite alreadyMember`);
    assert.equal(body.banned, false, `${side} invite banned`);
    assert.equal(body.guild.iconUrl, null, `${side} invite icon`);
  }
  await call('invite preview member', 'GET', invitePath, { who: 'member' });
  await call('invite preview unknown', 'GET', '/api/invites/abcdef0123456789', {
    who: 'outsider',
  });

  const limitedErrors = [
    ['maxUses negative', { maxUses: -1 }, 'Use a limit from 0 to 1000.'],
    ['maxUses fractional', { maxUses: 1.5 }, 'Use a limit from 0 to 1000.'],
    ['maxUses too large', { maxUses: 1001 }, 'Use a limit from 0 to 1000.'],
    ['maxUses text', { maxUses: 'abc' }, 'Use a limit from 0 to 1000.'],
    ['expires too large', { expiresInHours: 721 }, 'Use an end time from 0 to 720 hours.'],
    ['expires negative', { expiresInHours: -1 }, 'Use an end time from 0 to 720 hours.'],
    ['expires text', { expiresInHours: 'abc' }, 'Use an end time from 0 to 720 hours.'],
  ];
  for (const [label, body, message] of limitedErrors) {
    const answer = await call(`invite limited ${label}`, 'POST', limitedPath, { body });
    assert.equal(answer.rust.body.error, message, `invite limited ${label}`);
  }
  const unlimited = await call('invite limited unlimited', 'POST', limitedPath, {
    body: {},
  });
  for (const [side, body] of [
    ['Node', unlimited.node.body],
    ['Rust', unlimited.rust.body],
  ]) {
    assert.equal(body.invite.maxUses, null, `${side} unlimited maxUses`);
    assert.equal(body.invite.expiresAt, null, `${side} unlimited expiresAt`);
    assert.equal(body.invite.uses, 0, `${side} unlimited uses`);
    assert.ok(body.invite.createdAt > 0, `${side} unlimited createdAt`);
  }
  nodeWs.unlimitedCode = unlimited.node.body.invite.code;
  rustWs.unlimitedCode = unlimited.rust.body.invite.code;
  const expired = await call('invite limited instantly expired', 'POST', limitedPath, {
    body: { expiresInHours: 0.00000001 },
  });
  nodeWs.expiredCode = expired.node.body.invite.code;
  rustWs.expiredCode = expired.rust.body.invite.code;
  const expiredPreview = await call(
    'invite preview expired',
    'GET',
    (ws) => `/api/invites/${ws.expiredCode}`,
    { who: 'outsider' },
  );
  assert.equal(expiredPreview.rust.body.error, 'That invite has expired.');
  const oneUse = await call('invite limited one use', 'POST', limitedPath, {
    body: { maxUses: 1, expiresInHours: 1 },
  });
  for (const [side, body] of [
    ['Node', oneUse.node.body.invite],
    ['Rust', oneUse.rust.body.invite],
  ]) {
    assert.equal(body.maxUses, 1, `${side} one use maxUses`);
    assert.ok(body.expiresAt > Date.now(), `${side} one use expiry`);
  }
  nodeWs.oneCode = oneUse.node.body.invite.code;
  rustWs.oneCode = oneUse.rust.body.invite.code;
  const onePath = (ws) => `/api/invites/${ws.oneCode}`;
  const unlimitedPath = (ws) => `/api/invites/${ws.unlimitedCode}`;

  await call('invite join signed out', 'POST', onePath, {
    signedOut: true,
    body: {},
  });
  await call('invite preview one use', 'GET', onePath, { who: 'outsider' });
  const joined = await call('invite join outsider', 'POST', onePath, {
    who: 'outsider',
    body: {},
  });
  for (const [side, body, ws] of [
    ['Node', joined.node.body, nodeWs],
    ['Rust', joined.rust.body, rustWs],
  ]) {
    assert.equal(body.guild.role, 'member', `${side} joined role`);
    const self = body.guild.members.find((entry) => entry.id === ws.outsider.id);
    assert.ok(self, `${side} joined member listed`);
    assert.equal(self.role, 'member', `${side} joined member role`);
  }
  const limitPreview = await call('invite preview used one use', 'GET', onePath, {
    who: 'member',
  });
  assert.equal(limitPreview.rust.body.error, 'That invite has reached its use limit.');
  const limitJoin = await call('invite join used one use', 'POST', onePath, {
    who: 'outsider',
    body: {},
  });
  assert.equal(limitJoin.rust.body.error, 'That invite has reached its use limit.');
  await call('invite join already member', 'POST', unlimitedPath, {
    who: 'member',
    body: {},
  });
  const unlimitedUses = async (ws) =>
    Number(
      (
        await client.query('SELECT COUNT(*)::int AS n FROM invite_uses WHERE code = $1', [
          ws.unlimitedCode,
        ])
      ).rows[0].n,
    );
  assert.equal(await unlimitedUses(nodeWs), 0);
  assert.equal(await unlimitedUses(rustWs), 0);

  const botBanPath = (ws) => `/api/guilds/${ws.guildId}/bans/${ws.bot.id}`;
  await call('invite ban bot for join test', 'PUT', botBanPath, {
    who: 'owner',
    body: { reason: 'Spam' },
  });
  const bannedPreview = await call('invite preview banned', 'GET', unlimitedPath, {
    who: 'bot',
  });
  for (const [side, body] of [
    ['Node', bannedPreview.node.body],
    ['Rust', bannedPreview.rust.body],
  ]) {
    assert.equal(body.banned, true, `${side} banned preview`);
    assert.equal(body.alreadyMember, false, `${side} banned alreadyMember`);
  }
  const bannedJoin = await call('invite join banned', 'POST', unlimitedPath, {
    who: 'bot',
    body: {},
  });
  assert.equal(bannedJoin.rust.body.error, 'You are banned from this server.');
  await call('invite unban bot for join test', 'DELETE', botBanPath, { who: 'owner' });
  const botJoined = await call('invite join bot after unban', 'POST', unlimitedPath, {
    who: 'bot',
    body: {},
  });
  for (const [side, body, ws] of [
    ['Node', botJoined.node.body, nodeWs],
    ['Rust', botJoined.rust.body, rustWs],
  ]) {
    const self = body.guild.members.find((entry) => entry.id === ws.bot.id);
    assert.ok(self, `${side} bot rejoined listed`);
    assert.equal(self.role, 'member', `${side} bot rejoined role`);
  }
  assert.equal(await unlimitedUses(nodeWs), 1);
  assert.equal(await unlimitedUses(rustWs), 1);

  const welcomeRows = async (ws) =>
    (
      await client.query(
        'SELECT author_id, content FROM messages WHERE channel_id = $1 ORDER BY created_at, content',
        [ws.welcomeId],
      )
    ).rows.map((row) => [flowLabel(ws, row.author_id), row.content]);
  const nodeWelcome = await welcomeRows(nodeWs);
  const rustWelcome = await welcomeRows(rustWs);
  assert.deepEqual(nodeWelcome, rustWelcome, 'invite welcome rows');
  assert.deepEqual(rustWelcome, [
    ['<outsider>', 'Welcome here'],
    ['<bot>', 'Welcome here'],
  ]);
  const inviteState = async (ws) => {
    const invites = (
      await client.query(
        'SELECT max_uses, expires_at IS NOT NULL AS has_expiry FROM invites WHERE guild_id = $1 ORDER BY max_uses NULLS FIRST, has_expiry',
        [ws.guildId],
      )
    ).rows;
    const uses = (
      await client.query(
        'SELECT i.max_uses, count(u.code)::int AS uses FROM invites i LEFT JOIN invite_uses u ON u.code = i.code WHERE i.guild_id = $1 GROUP BY i.code, i.max_uses ORDER BY i.max_uses NULLS FIRST, uses',
        [ws.guildId],
      )
    ).rows;
    return { invites, uses };
  };
  assert.deepEqual(await inviteState(nodeWs), await inviteState(rustWs), 'invite DB state');
  console.log('ok  invite routes: Node and Rust match');
}

async function compareMemberFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'mn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'mr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false, normalize: custom } =
      options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: custom ?? ((value, side) => withFlowValues(wsFor(side), value)),
      },
    );
  };
  const memberPath = (key, suffix = '') => (ws) =>
    `/api/guilds/${ws.guildId}/members/${ws[key].id}${suffix}`;
  const guildPath = (suffix) => (ws) => `/api/guilds/${ws.guildId}${suffix}`;
  for (const ws of [nodeWs, rustWs]) ws.missing = crypto.randomUUID();
  const missingPath = (suffix = '') => (ws) =>
    `/api/guilds/${ws.guildId}/members/${ws.missing}${suffix}`;

  const nicknamePath = (key) => memberPath(key, '/nickname');
  await call('nickname signed out', 'PATCH', nicknamePath('member'), {
    signedOut: true,
    body: { nickname: 'Ada' },
  });
  await call('nickname outsider', 'PATCH', nicknamePath('member'), {
    who: 'outsider',
    body: { nickname: 'Ada' },
  });
  await call('nickname missing target', 'PATCH', missingPath('/nickname'), {
    body: { nickname: 'Ada' },
  });
  const nickSet = await call('nickname set self', 'PATCH', nicknamePath('member'), {
    who: 'member',
    body: { nickname: '  Ada  ' },
  });
  for (const [side, body] of [
    ['Node', nickSet.node.body],
    ['Rust', nickSet.rust.body],
  ]) {
    assert.equal(body.ok, true, `${side} nickname ok`);
    assert.equal(body.nickname, 'Ada', `${side} nickname value`);
    assert.equal(body.member.nickname, 'Ada', `${side} member nickname`);
    assert.equal(body.member.displayName, 'Ada', `${side} member display name`);
  }
  const nickLong = await call('nickname too long', 'PATCH', nicknamePath('member'), {
    who: 'member',
    body: { nickname: 'a'.repeat(33) },
  });
  assert.equal(nickLong.rust.body.error, 'Nickname must be 32 characters or fewer.');
  const nickBad = await call('nickname angle bracket', 'PATCH', nicknamePath('member'), {
    who: 'member',
    body: { nickname: 'bad<name>' },
  });
  assert.equal(nickBad.rust.body.error, 'Nickname cannot use <, > or backticks.');
  const nickReserved = await call('nickname reserved word', 'PATCH', nicknamePath('member'), {
    who: 'member',
    body: { nickname: 'mod' },
  });
  assert.equal(
    nickReserved.rust.body.error,
    'Nickname cannot be “mod”. That name is kept for the operator.',
  );
  await call('nickname member rename owner', 'PATCH', nicknamePath('owner'), {
    who: 'member',
    body: { nickname: 'Boss' },
  });
  const adminOwner = await call('nickname admin rename owner', 'PATCH', nicknamePath('owner'), {
    who: 'admin',
    body: { nickname: 'Boss' },
  });
  assert.equal(adminOwner.rust.body.error, 'Only the owner can change their own nickname.');
  await call('nickname admin rename member', 'PATCH', nicknamePath('member'), {
    who: 'admin',
    body: { nickname: '  Buddy  ' },
  });
  const nickClear = await call('nickname owner clear', 'PATCH', nicknamePath('member'), {
    body: { nickname: null },
  });
  for (const [side, body] of [
    ['Node', nickClear.node.body],
    ['Rust', nickClear.rust.body],
  ]) {
    assert.equal(body.nickname, null, `${side} nickname cleared`);
    assert.equal(body.member.displayName, 'User m', `${side} display name restored`);
  }

  await call('role member forbidden', 'PATCH', memberPath('bot'), {
    who: 'member',
    body: { role: 'admin' },
  });
  const roleSelf = await call('role owner self', 'PATCH', memberPath('owner'), {
    body: { role: 'member' },
  });
  assert.equal(roleSelf.rust.body.error, 'You cannot change your own role.');
  const rolePick = await call('role invalid choice', 'PATCH', memberPath('bot'), {
    body: { role: 'owner' },
  });
  assert.equal(rolePick.rust.body.error, 'Pick admin or member.');
  const roleMissing = await call('role missing target', 'PATCH', missingPath(), {
    body: { role: 'member' },
  });
  assert.equal(roleMissing.rust.body.error, 'That person is not in this server.');
  const roleBot = await call('role bot admin', 'PATCH', memberPath('bot'), {
    body: { role: 'admin' },
  });
  assert.equal(roleBot.rust.body.error, 'A bot cannot be an admin. Keep bots as members.');
  const rolePromote = await call('role promote member', 'PATCH', memberPath('member'), {
    body: { role: 'admin' },
  });
  for (const [side, body] of [
    ['Node', rolePromote.node.body],
    ['Rust', rolePromote.rust.body],
  ]) {
    assert.equal(body.member.role, 'admin', `${side} promoted role`);
  }

  await call('kick member forbidden', 'DELETE', memberPath('bot'), { who: 'member' });
  await call('kick outsider', 'DELETE', memberPath('bot'), { who: 'outsider' });
  const kickOwner = await call('kick owner self', 'DELETE', memberPath('owner'));
  assert.equal(
    kickOwner.rust.body.error,
    'The owner cannot be removed. Transfer ownership first.',
  );
  const kickSelf = await call('kick admin self', 'DELETE', memberPath('admin'), {
    who: 'admin',
  });
  assert.equal(kickSelf.rust.body.error, 'Use Leave to exit a server yourself.');
  const adminKickAdmin = await call('kick admin other admin', 'DELETE', memberPath('member'), {
    who: 'admin',
  });
  assert.equal(adminKickAdmin.rust.body.error, 'Only the owner can remove another admin.');
  await call('kick admin kicks bot', 'DELETE', memberPath('bot'), { who: 'admin' });
  await call('kick owner missing', 'DELETE', missingPath());
  await call('role demote member back', 'PATCH', memberPath('member'), {
    body: { role: 'member' },
  });

  await call('timeout member forbidden', 'PATCH', memberPath('member', '/timeout'), {
    who: 'member',
    body: { minutes: 60 },
  });
  const timeoutSelf = await call('timeout self', 'PATCH', memberPath('owner', '/timeout'), {
    body: { minutes: 60 },
  });
  assert.equal(timeoutSelf.rust.body.error, 'You cannot moderate yourself.');
  await call('timeout missing target', 'PATCH', missingPath('/timeout'), {
    body: { minutes: 60 },
  });
  const timeoutOwner = await call('timeout admin targets owner', 'PATCH', memberPath('owner', '/timeout'), {
    who: 'admin',
    body: { minutes: 60 },
  });
  assert.equal(timeoutOwner.rust.body.error, 'The owner cannot be moderated.');
  const timeoutPick = await call('timeout bad minutes', 'PATCH', memberPath('member', '/timeout'), {
    body: { minutes: 30 },
  });
  assert.equal(
    timeoutPick.rust.body.error,
    'Pick 1 hour, 5 hours, 1 day, 1 week or 4 weeks.',
  );
  const timeoutText = await call(
    'timeout string minutes',
    'PATCH',
    memberPath('member', '/timeout'),
    { body: { minutes: '60', reason: '  Cool   down  ' } },
  );
  for (const [side, body] of [
    ['Node', timeoutText.node.body],
    ['Rust', timeoutText.rust.body],
  ]) {
    assert.equal(body.ok, true, `${side} timeout ok`);
    assert.equal(typeof body.timeoutUntil, 'number', `${side} timeout number`);
    assert.ok(body.timeoutUntil > Date.now(), `${side} timeout future`);
    assert.ok(body.timeoutUntil <= Date.now() + 61 * 60_000, `${side} timeout length`);
  }
  const timeoutRow = async (ws) =>
    (
      await client.query(
        'SELECT until, moderator_id FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2',
        [ws.guildId, ws.member.id],
      )
    ).rows[0];
  const nodeTimeout = await timeoutRow(nodeWs);
  const rustTimeout = await timeoutRow(rustWs);
  assert.equal(flowLabel(nodeWs, nodeTimeout.moderator_id), '<owner>');
  assert.equal(flowLabel(rustWs, rustTimeout.moderator_id), '<owner>');
  assert.ok(Number(rustTimeout.until) > Date.now());
  const timeoutClear = await call(
    'timeout clear',
    'PATCH',
    memberPath('member', '/timeout'),
    { body: { minutes: 0, reason: 'ignored' } },
  );
  assert.equal(timeoutClear.rust.body.timeoutUntil, null);
  assert.equal(await timeoutRow(nodeWs), undefined);
  assert.equal(await timeoutRow(rustWs), undefined);

  const admin2faPath = guildPath('/admin-2fa');
  await call('moderation 2fa enable', 'PATCH', admin2faPath, {
    body: { require: true },
  });
  const blockedTimeout = await call(
    'timeout admin blocked by 2fa',
    'PATCH',
    memberPath('member', '/timeout'),
    { who: 'admin', body: { minutes: 60 } },
  );
  assert.equal(
    blockedTimeout.rust.body.error,
    'This server asks admins to turn on two-factor sign-in first. Account, then Security.',
  );
  await call('timeout owner exempt from 2fa', 'PATCH', memberPath('member', '/timeout'), {
    body: { minutes: 60 },
  });
  await call('timeout owner clear with 2fa', 'PATCH', memberPath('member', '/timeout'), {
    body: { minutes: 0 },
  });
  await call('moderation 2fa disable', 'PATCH', admin2faPath, {
    body: { require: false },
  });

  const addMember = async (ws, key) => {
    await client.query(
      "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT (guild_id, user_id) DO UPDATE SET role = 'member'",
      [ws.guildId, ws[key].id, Date.now()],
    );
  };
  for (const ws of [nodeWs, rustWs]) await addMember(ws, 'bot');

  const bansPath = guildPath('/bans');
  const banPath = (key) => (ws) => `/api/guilds/${ws.guildId}/bans/${ws[key].id}`;
  await call('bans member forbidden', 'GET', bansPath, { who: 'member' });
  await call('bans outsider', 'GET', bansPath, { who: 'outsider' });
  const bansEmpty = await call('bans owner list', 'GET', bansPath);
  assert.deepEqual(bansEmpty.rust.body, { bans: [] });
  const banMissing = await call('ban missing member', 'PUT', banPath('outsider'), {
    body: { reason: 'Spam' },
  });
  assert.equal(banMissing.rust.body.error, 'That person is not in this server.');
  const banSelf = await call('ban owner self', 'PUT', banPath('owner'), {
    body: { reason: 'Spam' },
  });
  assert.equal(banSelf.rust.body.error, 'You cannot moderate yourself.');
  const banOwner = await call('ban admin targets owner', 'PUT', banPath('owner'), {
    who: 'admin',
    body: { reason: 'Spam' },
  });
  assert.equal(banOwner.rust.body.error, 'The owner cannot be moderated.');
  const banBot = await call('ban admin bans bot', 'PUT', banPath('bot'), {
    who: 'admin',
    body: { reason: '  Spam   link  ' },
  });
  assert.equal(banBot.rust.body.ok, true);
  const banRow = async (ws) =>
    (
      await client.query(
        'SELECT user_id, banned_by, reason FROM guild_bans WHERE guild_id = $1 AND user_id = $2',
        [ws.guildId, ws.bot.id],
      )
    ).rows[0];
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await banRow(ws);
    assert.equal(row.reason, 'Spam link', `${side} ban reason`);
    assert.equal(flowLabel(ws, row.banned_by), '<admin>', `${side} banned by`);
    const member = await client.query(
      'SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2',
      [ws.guildId, ws.bot.id],
    );
    assert.equal(member.rowCount, 0, `${side} banned member removed`);
  }
  await call('ban removed member again', 'PUT', banPath('bot'), {
    body: { reason: 'Spam' },
  });
  const banList = await call('bans list with entry', 'GET', bansPath);
  for (const [side, body] of [
    ['Node', banList.node.body],
    ['Rust', banList.rust.body],
  ]) {
    assert.equal(body.bans.length, 1, `${side} ban list length`);
    assert.equal(body.bans[0].reason, 'Spam link', `${side} ban list reason`);
    assert.equal(body.bans[0].bannedBy, 'User a', `${side} ban list actor`);
    assert.equal(body.bans[0].avatarUrl, null, `${side} ban list avatar`);
  }
  await call('unban member forbidden', 'DELETE', banPath('bot'), { who: 'member' });
  await call('unban not banned admin', 'DELETE', banPath('admin'));
  await call('unban outsider not banned', 'DELETE', banPath('outsider'));
  await call('unban bot', 'DELETE', banPath('bot'));
  await call('unban bot again', 'DELETE', banPath('bot'));
  for (const ws of [nodeWs, rustWs]) await addMember(ws, 'bot');

  const auditNormalize = (value, side) => {
    const base = withFlowValues(wsFor(side), value);
    if (base && Array.isArray(base.entries)) {
      base.entries = [...base.entries].sort((left, right) => {
        const key = (entry) =>
          JSON.stringify([
            entry.action,
            entry.actor?.name,
            entry.target?.id,
            entry.target?.name,
            entry.note,
          ]);
        return key(left).localeCompare(key(right));
      });
    }
    return base;
  };
  const auditPath = (ws) => `/api/guilds/${ws.guildId}/audit`;
  await call('audit signed out', 'GET', auditPath, { signedOut: true });
  await call('audit member forbidden', 'GET', auditPath, { who: 'member' });
  const audit = await call('audit owner list', 'GET', auditPath, {
    normalize: auditNormalize,
  });
  const auditActions = audit.rust.body.entries.map((entry) => entry.action);
  for (const action of [
    'nickname_update',
    'role_update',
    'kick',
    'timeout',
    'timeout_clear',
    'ban',
    'unban',
  ]) {
    assert.ok(auditActions.includes(action), `audit entries include ${action}`);
  }
  await call('audit owner before huge', 'GET', (ws) => `/api/guilds/${ws.guildId}/audit?before=9999999999999`, {
    normalize: auditNormalize,
  });
  await call('audit owner before zero', 'GET', (ws) => `/api/guilds/${ws.guildId}/audit?before=0`, {
    normalize: auditNormalize,
  });
  await call(
    'audit owner before duplicate',
    'GET',
    (ws) => `/api/guilds/${ws.guildId}/audit?before=1&before=2`,
    { normalize: auditNormalize },
  );
  await call(
    'audit owner before bracket',
    'GET',
    (ws) => `/api/guilds/${ws.guildId}/audit?before[]=9999999999999`,
    { normalize: auditNormalize },
  );

  const transferPath = guildPath('/transfer');
  await call('transfer outsider', 'POST', transferPath, {
    who: 'outsider',
    nodeBody: { userId: nodeWs.admin.id },
    rustBody: { userId: rustWs.admin.id },
  });
  const transferSelf = await call(
    'transfer self',
    'POST',
    transferPath,
    { body: { userId: nodeWs.owner.id }, rustBody: { userId: rustWs.owner.id } },
  );
  assert.equal(transferSelf.rust.body.error, 'You already own this server.');
  const transferMissing = await call('transfer outsider target', 'POST', transferPath, {
    body: { userId: nodeWs.outsider.id },
    rustBody: { userId: rustWs.outsider.id },
  });
  assert.equal(transferMissing.rust.body.error, 'Pick someone who is in this server.');
  const transferBot = await call('transfer bot target', 'POST', transferPath, {
    body: { userId: nodeWs.bot.id },
    rustBody: { userId: rustWs.bot.id },
  });
  assert.equal(transferBot.rust.body.error, 'A bot cannot own a server.');
  const transferAdmin = await call('transfer to admin', 'POST', transferPath, {
    body: { userId: nodeWs.admin.id },
    rustBody: { userId: rustWs.admin.id },
  });
  for (const [side, body, ws] of [
    ['Node', transferAdmin.node.body, nodeWs],
    ['Rust', transferAdmin.rust.body, rustWs],
  ]) {
    assert.equal(body.ok, true, `${side} transfer ok`);
    assert.equal(body.guild.ownerId, ws.admin.id, `${side} new owner`);
    assert.equal(body.guild.role, 'admin', `${side} old owner role`);
  }
  const transferBack = await call('transfer back to owner', 'POST', transferPath, {
    who: 'admin',
    body: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  for (const [side, body, ws] of [
    ['Node', transferBack.node.body, nodeWs],
    ['Rust', transferBack.rust.body, rustWs],
  ]) {
    assert.equal(body.guild.ownerId, ws.owner.id, `${side} owner restored`);
    assert.equal(body.guild.role, 'admin', `${side} returning owner role`);
  }

  const auditRowsFor = async (ws) =>
    (
      await client.query(
        "SELECT action, target_name, note FROM guild_audit WHERE guild_id = $1 ORDER BY action, COALESCE(target_name, ''), COALESCE(note, '')",
        [ws.guildId],
      )
    ).rows.map((row) => [row.action, row.target_name, row.note]);
  assert.deepEqual(await auditRowsFor(nodeWs), await auditRowsFor(rustWs), 'member audit rows');
  const memberState = async (ws) => {
    const members = (
      await client.query(
        'SELECT user_id, role, nickname FROM guild_members WHERE guild_id = $1 ORDER BY user_id',
        [ws.guildId],
      )
    ).rows
      .map((row) => [flowLabel(ws, row.user_id), row.role, row.nickname])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    const owner = (
      await client.query('SELECT owner_id FROM guilds WHERE id = $1', [ws.guildId])
    ).rows[0].owner_id;
    const bans = (
      await client.query('SELECT user_id, reason FROM guild_bans WHERE guild_id = $1', [ws.guildId])
    ).rows;
    const timeouts = (
      await client.query('SELECT user_id FROM guild_timeouts WHERE guild_id = $1', [ws.guildId])
    ).rows;
    return {
      members,
      owner: flowLabel(ws, owner),
      bans: bans.length,
      timeouts: timeouts.length,
    };
  };
  assert.deepEqual(await memberState(nodeWs), await memberState(rustWs), 'member DB state');
  console.log('ok  member moderation routes: Node and Rust match');
}

function messageNormalizeValue(ws, value) {
  const pairs = [
    ['owner', ws.owner],
    ['member', ws.member],
    ['admin', ws.admin],
    ['bot', ws.bot],
    ['outsider', ws.outsider],
  ];
  if (ws.operator) pairs.push(['operator', ws.operator]);
  if (ws.target) pairs.push(['target', ws.target]);
  const replaceText = (text) => {
    let out = text;
    for (const [label, user] of pairs) {
      out = out.split(user.username).join(`<username-${label}>`);
    }
    return out;
  };
  const replaceWalk = (entry) => {
    if (Array.isArray(entry)) return entry.map(replaceWalk);
    if (entry && typeof entry === 'object') {
      const out = {};
      for (const [key, val] of Object.entries(entry)) out[key] = replaceWalk(val);
      return out;
    }
    return typeof entry === 'string' ? replaceText(entry) : entry;
  };
  return withFlowValues(ws, replaceWalk(value));
}

function dmNormalizeValue(ws, value) {
  const replace = (entry, key) => {
    if (Array.isArray(entry)) return entry.map((item) => replace(item, ''));
    if (entry && typeof entry === 'object') {
      const out = {};
      for (const [entryKey, entryValue] of Object.entries(entry)) {
        if (
          entryKey === 'code' &&
          typeof entryValue === 'string' &&
          /^[A-Za-z0-9_-]{12}$/.test(entryValue)
        ) {
          out[entryKey] = '<dm-link>';
        } else if (
          entryKey === 'path' &&
          typeof entryValue === 'string' &&
          /^\/dm-invite\/[A-Za-z0-9_-]{12}$/.test(entryValue)
        ) {
          out[entryKey] = '/dm-invite/<dm-link>';
        } else {
          out[entryKey] = replace(entryValue, entryKey);
        }
      }
      return out;
    }
    if (
      typeof entry === 'string' &&
      key === 'path' &&
      /^\/dm-invite\/[A-Za-z0-9_-]{12}$/.test(entry)
    ) {
      return '/dm-invite/<dm-link>';
    }
    return entry;
  };
  return messageNormalizeValue(ws, replace(value, ''));
}

async function compareExtraMessageFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'exn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'exr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const pause = (ms = 12) => new Promise((resolve) => setTimeout(resolve, ms));
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false, normalize: custom } =
      options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: custom ?? ((value, side) => messageNormalizeValue(wsFor(side), value)),
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
    nodeWs[label] = nodeValue;
    rustWs[label] = rustValue;
  };
  const channelPath = (key, suffix = '') => (ws) => `/api/channels/${ws[key]}${suffix}`;
  const messagePath = (key, suffix = '') => (ws) => `/api/messages/${ws[key]}${suffix}`;
  const seedAt = Date.now() - 200_000;
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [ws.guildId, ws.member.id, seedAt],
    );
    const pair = [ws.owner.id, ws.member.id].sort();
    ws.dmId = crypto.randomUUID();
    ws.dmMsg = crypto.randomUUID();
    await client.query(
      'INSERT INTO dms (id, user_a, user_b, is_group, created_at) VALUES ($1, $2, $3, FALSE, $4)',
      [ws.dmId, pair[0], pair[1], seedAt],
    );
    await client.query(
      'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3), ($1, $4, $5)',
      [ws.dmId, pair[0], seedAt, pair[1], seedAt + 1],
    );
    await client.query(
      "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at) VALUES ($1, $2, $3, 'Saved dm body', $4)",
      [ws.dmMsg, ws.dmId, ws.member.id, seedAt + 10],
    );
    ws.dmSearchMsg = crypto.randomUUID();
    await client.query(
      "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at) VALUES ($1, $2, $3, 'Needle in a private chat', $4)",
      [ws.dmSearchMsg, ws.dmId, ws.member.id, seedAt + 11],
    );
    ws.searchMsg1 = crypto.randomUUID();
    ws.searchMsg2 = crypto.randomUUID();
    ws.hiddenMsg = crypto.randomUUID();
    ws.normalMsg = crypto.randomUUID();
    ws.oldSearchMsg = crypto.randomUUID();
    await client.query(
      `INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES
         ($1, $2, $3, 'Needle in the first haystack https://example.com/one', $4),
         ($5, $2, $6, 'Second needle from owner', $7),
         ($8, $9, $6, 'Hidden needle nobody sees', $10),
         ($11, $2, $6, 'Saved channel body', $12),
         ($13, $2, $6, 'Relic from long ago', $14)`,
      [
        ws.searchMsg1,
        ws.generalId,
        ws.member.id,
        seedAt + 20,
        ws.searchMsg2,
        ws.owner.id,
        seedAt + 21,
        ws.hiddenMsg,
        ws.hiddenId,
        seedAt + 22,
        ws.normalMsg,
        seedAt + 23,
        ws.oldSearchMsg,
        Date.now() - 400 * 24 * 60 * 60 * 1000,
      ],
    );
  }
  for (const key of [
    'dmId',
    'dmMsg',
    'dmSearchMsg',
    'searchMsg1',
    'searchMsg2',
    'hiddenMsg',
    'normalMsg',
    'oldSearchMsg',
  ]) {
    markIds(`<extra-${key}>`, nodeWs[key], rustWs[key]);
  }

  /* polls */
  await call('poll create signed out', 'POST', channelPath('generalId', '/polls'), {
    signedOut: true,
    body: { question: 'Q', options: ['A', 'B'] },
  });
  const pollCreated = await call('poll create', 'POST', channelPath('generalId', '/polls'), {
    who: 'owner',
    body: {
      question: '  Best  snack? ',
      options: ['  Chips ', { text: 'Fruit' }],
      durationHours: 1,
    },
  });
  markIds('<poll-msg>', pollCreated.node.body.message.id, pollCreated.rust.body.message.id);
  nodeWs.pollMsg = pollCreated.node.body.message.id;
  rustWs.pollMsg = pollCreated.rust.body.message.id;
  for (const [side, body] of [
    ['Node', pollCreated.node.body],
    ['Rust', pollCreated.rust.body],
  ]) {
    assert.equal(body.message.content, 'Best  snack?', `${side} poll content`);
    assert.deepEqual(
      body.message.poll.options.map((option) => option.text),
      ['Chips', 'Fruit'],
      `${side} poll options`,
    );
    assert.equal(body.message.poll.totalVotes, 0, `${side} poll votes`);
    assert.equal(body.message.poll.closed, false, `${side} poll closed`);
  }
  const pollErrors = [
    ['poll create no question', { question: '  ', options: ['A', 'B'] }],
    ['poll create one option', { question: 'Q', options: ['A'] }],
    [
      'poll create eleven options',
      { question: 'Q', options: Array.from({ length: 11 }, (_, index) => `o${index}`) },
    ],
    ['poll create empty option', { question: 'Q', options: ['A', '  '] }],
    ['poll create long option', { question: 'Q', options: ['A', 'b'.repeat(56)] }],
    ['poll create duplicate options', { question: 'Q', options: ['Tea', ' tea '] }],
    ['poll create long question', { question: 'q'.repeat(301), options: ['A', 'B'] }],
    ['poll create bad duration', { question: 'Q', options: ['A', 'B'], durationHours: 2 }],
    ['poll create fraction duration', { question: 'Q', options: ['A', 'B'], durationHours: 1.5 }],
    ['poll create null options', { question: 'Q', options: null }],
  ];
  for (const [label, body] of pollErrors) {
    await call(label, 'POST', channelPath('generalId', '/polls'), { who: 'owner', body });
  }
  await call('poll create voice channel', 'POST', channelPath('voiceId', '/polls'), {
    who: 'owner',
    body: { question: 'Q', options: ['A', 'B'] },
  });
  await call('poll create forum channel', 'POST', channelPath('forumId', '/polls'), {
    who: 'owner',
    body: { question: 'Q', options: ['A', 'B'] },
  });
  await call('poll create hidden member', 'POST', channelPath('hiddenId', '/polls'), {
    who: 'member',
    body: { question: 'Q', options: ['A', 'B'] },
  });
  await call('poll create outsider', 'POST', channelPath('generalId', '/polls'), {
    who: 'outsider',
    body: { question: 'Q', options: ['A', 'B'] },
  });
  const votePath = messagePath('pollMsg', '/poll/vote');
  await call('poll vote signed out', 'POST', votePath, {
    signedOut: true,
    body: { optionIndex: 0 },
  });
  const voteOne = await call('poll vote owner', 'POST', votePath, {
    who: 'owner',
    body: { optionIndex: 0 },
  });
  assert.equal(voteOne.rust.body.message.poll.myVote, 0, 'poll vote myVote');
  assert.equal(voteOne.rust.body.message.poll.totalVotes, 1, 'poll vote total');
  await call('poll vote move', 'POST', votePath, { who: 'owner', body: { optionIndex: 1 } });
  await call('poll vote member', 'POST', votePath, { who: 'member', body: { optionIndex: 1 } });
  await call('poll vote string index', 'POST', votePath, {
    who: 'member',
    body: { optionIndex: '0' },
  });
  await call('poll vote out of range', 'POST', votePath, {
    who: 'owner',
    body: { optionIndex: 2 },
  });
  await call('poll vote fractional', 'POST', votePath, {
    who: 'owner',
    body: { optionIndex: 0.5 },
  });
  await call('poll vote remove', 'POST', votePath, {
    who: 'owner',
    body: { optionIndex: 0, remove: true },
  });
  await call('poll vote remove non-true', 'POST', votePath, {
    who: 'owner',
    body: { optionIndex: 0, remove: 'true' },
  });
  await call('poll vote not a poll', 'POST', messagePath('normalMsg', '/poll/vote'), {
    who: 'owner',
    body: { optionIndex: 0 },
  });
  await call('poll vote outsider', 'POST', votePath, {
    who: 'outsider',
    body: { optionIndex: 0 },
  });
  await call('poll message page', 'GET', channelPath('generalId', '/messages'));

  /* forums */
  await call('forum posts signed out', 'GET', channelPath('forumId', '/forum-posts'), {
    signedOut: true,
  });
  const forumEmpty = await call('forum posts empty', 'GET', channelPath('forumId', '/forum-posts'));
  for (const [side, body] of [
    ['Node', forumEmpty.node.body],
    ['Rust', forumEmpty.rust.body],
  ]) {
    assert.deepEqual(body.posts, [], `${side} forum empty`);
    assert.deepEqual(body.tags, ['Help', 'News'], `${side} forum tags`);
    assert.equal(body.sort, 'active', `${side} forum sort`);
    assert.equal(body.tag, null, `${side} forum tag`);
  }
  const forumCreated = await call('forum post create', 'POST', channelPath('forumId', '/forum-posts'), {
    who: 'owner',
    body: { title: '  First   post ', content: ' Body here ', tags: ['help'] },
  });
  markIds('<forum-post>', forumCreated.node.body.post.id, forumCreated.rust.body.post.id);
  nodeWs.forumPost = forumCreated.node.body.post.id;
  rustWs.forumPost = forumCreated.rust.body.post.id;
  for (const [side, body] of [
    ['Node', forumCreated.node.body],
    ['Rust', forumCreated.rust.body],
  ]) {
    assert.deepEqual(body.post, body.message, `${side} forum post mirrors message`);
    assert.equal(body.post.forumTitle, 'First post', `${side} forum title`);
    assert.deepEqual(body.post.forumTags, ['Help'], `${side} forum post tags`);
  }
  const forumErrors = [
    ['forum post signed out', 'POST', channelPath('forumId', '/forum-posts'), { signedOut: true, body: { title: 'No', content: 'x' } }],
    ['forum post outsider', 'POST', channelPath('forumId', '/forum-posts'), { who: 'outsider', body: { title: 'No', content: 'x' } }],
    ['forum post on text channel', 'POST', channelPath('generalId', '/forum-posts'), { body: { title: 'No', content: 'x' } }],
    ['forum post short title', 'POST', channelPath('forumId', '/forum-posts'), { body: { title: 'x', content: 'Body' } }],
    ['forum post angle title', 'POST', channelPath('forumId', '/forum-posts'), { body: { title: 'Bad <title>', content: 'Body' } }],
    ['forum post empty body', 'POST', channelPath('forumId', '/forum-posts'), { body: { title: 'Good title', content: '  ' } }],
    ['forum post unknown tag', 'POST', channelPath('forumId', '/forum-posts'), { body: { title: 'Good title', content: 'Body', tags: ['nope'] } }],
    ['forum post string tags', 'POST', channelPath('forumId', '/forum-posts'), { body: { title: 'Good title', content: 'Body', tags: 'Help' } }],
    ['forum meta unknown post', 'PATCH', `/api/messages/${crypto.randomUUID()}/forum-meta`, { body: { title: 'Nope' } }],
    ['forum meta non-forum', 'PATCH', messagePath('normalMsg', '/forum-meta'), { body: { title: 'Nope' } }],
    ['forum meta empty body', 'PATCH', messagePath('forumPost', '/forum-meta'), { body: {} }],
    ['forum meta short title', 'PATCH', messagePath('forumPost', '/forum-meta'), { body: { title: 'x' } }],
    ['forum meta member rename other', 'PATCH', messagePath('forumPost', '/forum-meta'), { who: 'member', body: { title: 'Not mine' } }],
    ['forum meta member lock', 'PATCH', messagePath('forumPost', '/forum-meta'), { who: 'member', body: { locked: true } }],
    ['forum meta member pin', 'PATCH', messagePath('forumPost', '/forum-meta'), { who: 'member', body: { pinned: true } }],
  ];
  for (const [label, method, pathFn, options] of forumErrors) {
    await call(label, method, pathFn, options);
  }
  const memberPost = await call('forum post member create', 'POST', channelPath('forumId', '/forum-posts'), {
    who: 'member',
    body: { title: 'Member post', content: 'Member body', tags: [] },
  });
  markIds('<forum-member-post>', memberPost.node.body.post.id, memberPost.rust.body.post.id);
  nodeWs.memberPost = memberPost.node.body.post.id;
  rustWs.memberPost = memberPost.rust.body.post.id;
  await call('forum meta owner title', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { title: 'Renamed post' },
  });
  await call('forum meta owner tags', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { tags: ['Help', 'News', 'help'] },
  });
  await call('forum meta owner lock', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { locked: true },
  });
  await call('forum meta owner unlock', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { locked: false },
  });
  await call('forum meta owner pin', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { pinned: true },
  });
  await call('forum meta owner pin again', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { pinned: true },
  });
  await call('forum meta owner unpin', 'PATCH', messagePath('forumPost', '/forum-meta'), {
    body: { pinned: false },
  });
  await call('forum meta member own title', 'PATCH', messagePath('memberPost', '/forum-meta'), {
    who: 'member',
    body: { title: 'Member renamed' },
  });
  await call('forum meta owner rename member post', 'PATCH', messagePath('memberPost', '/forum-meta'), {
    body: { title: 'Owner renamed' },
  });
  for (const [label, suffix] of [
    ['forum list default', ''],
    ['forum list new', '?sort=new'],
    ['forum list active', '?sort=active'],
    ['forum list weird sort', '?sort=old'],
    ['forum list tag', '?tag=help'],
    ['forum list tag upper', '?tag=HELP&sort=new'],
    ['forum list unknown tag', '?tag=missing'],
  ]) {
    await call(label, 'GET', channelPath('forumId', `/forum-posts${suffix}`));
  }
  await call('forum posts hidden member', 'GET', channelPath('hiddenId', '/forum-posts'), {
    who: 'member',
  });

  /* channel read and typing */
  await call('channel read signed out', 'POST', channelPath('generalId', '/read'), {
    signedOut: true,
    body: { at: 12345 },
  });
  await call('channel read owner explicit', 'POST', channelPath('generalId', '/read'), {
    body: { at: seedAt + 999 },
  });
  await call('channel read owner empty', 'POST', channelPath('generalId', '/read'), {
    body: {},
  });
  await call('channel read member string', 'POST', channelPath('generalId', '/read'), {
    who: 'member',
    body: { at: '123456789' },
  });
  await call('channel read member null', 'POST', channelPath('generalId', '/read'), {
    who: 'member',
    body: { at: null },
  });
  await call('channel read hidden member', 'POST', channelPath('hiddenId', '/read'), {
    who: 'member',
    body: { at: 1 },
  });
  await call('channel read unknown', 'POST', `/api/channels/${crypto.randomUUID()}/read`, {
    body: { at: 1 },
  });
  await call('channel typing signed out', 'POST', channelPath('generalId', '/typing'), {
    signedOut: true,
  });
  await call('channel typing owner', 'POST', channelPath('generalId', '/typing'));
  await call('channel typing member', 'POST', channelPath('generalId', '/typing'), {
    who: 'member',
  });
  await call('channel typing hidden member', 'POST', channelPath('hiddenId', '/typing'), {
    who: 'member',
  });
  await call('channel typing unknown', 'POST', `/api/channels/${crypto.randomUUID()}/typing`);

  /* message search */
  await call('search signed out', 'GET', '/api/search/messages?q=needle', { signedOut: true });
  const searchCalls = [
    ['search short query', '/api/search/messages?q=n'],
    ['search empty query', '/api/search/messages?q='],
    ['search no query', '/api/search/messages'],
    ['search text', '/api/search/messages?q=needle'],
    ['search case', '/api/search/messages?q=NEEDLE'],
    ['search zero results', '/api/search/messages?q=zzzznotfound'],
    ['search from member', `/api/search/messages?q=${encodeURIComponent('needle from:member')}`],
    ['search from me', `/api/search/messages?q=${encodeURIComponent('needle from:me')}`],
    ['search in general', `/api/search/messages?q=${encodeURIComponent('needle in:general')}`],
    ['search has link', `/api/search/messages?q=${encodeURIComponent('has:link')}`],
    ['search before old', `/api/search/messages?q=${encodeURIComponent('needle before:2020-01-01')}`],
    ['search after old', `/api/search/messages?q=${encodeURIComponent('needle after:2020-01-01')}`],
    ['search bad has', `/api/search/messages?q=${encodeURIComponent('has:gif')}`],
    ['search empty from', `/api/search/messages?q=${encodeURIComponent('from:')}`],
    ['search empty in', `/api/search/messages?q=${encodeURIComponent('in:')}`],
    ['search bad date', `/api/search/messages?q=${encodeURIComponent('before:2026-13-01')}`],
    ['search reversed dates', `/api/search/messages?q=${encodeURIComponent('after:2026-02-01 before:2026-01-01')}`],
  ];
  for (const [label, pathname] of searchCalls) {
    await call(label, 'GET', pathname);
  }
  const searchDm = await call('search dm hit', 'GET', '/api/search/messages?q=needle');
  for (const [side, ws, body] of [
    ['Node', nodeWs, searchDm.node.body],
    ['Rust', rustWs, searchDm.rust.body],
  ]) {
    assert.equal(
      body.results.filter((row) => row.dmId === ws.dmId).length,
      1,
      `${side} search returns the DM hit`,
    );
    assert.equal(
      body.results.find((row) => row.dmId === ws.dmId)?.id,
      ws.dmSearchMsg,
      `${side} search returns the DM hit id`,
    );
  }
  const updatePlan = (plan) =>
    client.query('UPDATE users SET plan = $1 WHERE id = ANY($2::text[])', [
      plan,
      [nodeWs.owner.id, rustWs.owner.id],
    ]);
  await call('search old outside free window', 'GET', '/api/search/messages?q=relic');
  await updatePlan('plus');
  const searchPlus = await call(
    'search old inside plus window',
    'GET',
    '/api/search/messages?q=relic',
  );
  for (const [side, body] of [
    ['Node', searchPlus.node.body],
    ['Rust', searchPlus.rust.body],
  ]) {
    assert.equal(body.results.length, 1, `${side} plus window finds the old message`);
  }
  await updatePlan('pro');
  const searchPro = await call('search old inside pro window', 'GET', '/api/search/messages?q=relic');
  for (const [side, body] of [
    ['Node', searchPro.node.body],
    ['Rust', searchPro.rust.body],
  ]) {
    assert.equal(body.results.length, 1, `${side} pro window finds the old message`);
  }
  await updatePlan('free');
  const searchFreeAgain = await call('search old free again', 'GET', '/api/search/messages?q=relic');
  for (const [side, body] of [
    ['Node', searchFreeAgain.node.body],
    ['Rust', searchFreeAgain.rust.body],
  ]) {
    assert.equal(body.results.length, 0, `${side} free window hides the old message again`);
  }
  await call('search member text', 'GET', '/api/search/messages?q=needle', { who: 'member' });
  await call('search in one channel', 'GET', (ws) => `/api/search/messages?q=needle&channelId=${ws.generalId}`);
  await call('search in one channel with in', 'GET', (ws) => `/api/search/messages?q=${encodeURIComponent('needle in:general')}&channelId=${ws.generalId}`);
  await call('search in one channel mismatch', 'GET', (ws) => `/api/search/messages?q=${encodeURIComponent('needle in:welcome')}&channelId=${ws.generalId}`);
  await call('search in general skips dms', 'GET', (ws) => `/api/search/messages?q=${encodeURIComponent('needle in:general')}`);
  await call('search channelId hidden member', 'GET', (ws) => `/api/search/messages?q=needle&channelId=${ws.hiddenId}`, { who: 'member' });
  await call('search channelId unknown', 'GET', `/api/search/messages?q=needle&channelId=${crypto.randomUUID()}`);

  /* saved messages */
  await call('saved signed out', 'GET', '/api/saved', { signedOut: true });
  await call('save signed out', 'PUT', messagePath('normalMsg', '/save'), { signedOut: true });
  await call('saved empty', 'GET', '/api/saved');
  await call('save unknown message', 'PUT', `/api/messages/${crypto.randomUUID()}/save`);
  await call('save hidden member', 'PUT', messagePath('hiddenMsg', '/save'), { who: 'member' });
  await call('save dm message outsider', 'PUT', `/api/dm-messages/${crypto.randomUUID()}/save`, { who: 'outsider' });
  const savedChannel = await call('save channel message', 'PUT', messagePath('normalMsg', '/save'));
  assert.equal(savedChannel.rust.body.alreadySaved, false, 'save channel alreadySaved');
  const savedChannelAgain = await call('save channel message again', 'PUT', messagePath('normalMsg', '/save'));
  assert.equal(savedChannelAgain.rust.body.alreadySaved, true, 'save channel repeat');
  await pause(5);
  const savedDm = await call('save dm message', 'PUT', (ws) => `/api/dm-messages/${ws.dmMsg}/save`);
  assert.equal(savedDm.rust.body.alreadySaved, false, 'save dm alreadySaved');
  await pause(5);
  await call('saved list both', 'GET', '/api/saved');
  await call('saved list member', 'GET', '/api/saved', { who: 'member' });
  await call('unsave channel message', 'DELETE', messagePath('normalMsg', '/save'));
  await call('unsave channel message again', 'DELETE', messagePath('normalMsg', '/save'));
  await call('unsave dm message', 'DELETE', (ws) => `/api/dm-messages/${ws.dmMsg}/save`);
  await call('unsave dm outsider', 'DELETE', `/api/dm-messages/${crypto.randomUUID()}/save`, {
    who: 'outsider',
  });
  await call('saved list empty', 'GET', '/api/saved');
  console.log('ok  polls, forums, activity, search and saved routes: Node and Rust match');
}

async function compareNotificationFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'ntn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'ntr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false } = options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: (value, side) => withFlowValues(wsFor(side), value),
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
  };
  const seedAt = Date.now() - 120_000;
  for (const ws of [nodeWs, rustWs]) {
    const msgMention = crypto.randomUUID();
    const msgMentionHidden = crypto.randomUUID();
    const msgParent = crypto.randomUUID();
    const msgReply = crypto.randomUUID();
    const msgHiddenParent = crypto.randomUUID();
    const msgHiddenReply = crypto.randomUUID();
    ws.noteMentionMsg = msgMention;
    ws.noteReplyMsg = msgReply;
    ws.noteMentionRow = crypto.randomUUID();
    ws.noteHiddenMentionRow = crypto.randomUUID();
    ws.noteReplyRow = crypto.randomUUID();
    ws.noteHiddenReplyRow = crypto.randomUUID();
    await client.query(
      `INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES
         ($1, $2, $3, 'Please read this general mention', $4),
         ($5, $6, $7, 'Hidden mention text', $8),
         ($9, $2, $3, 'Parent text for a reply', $10),
         ($11, $2, $3, 'Reply content in general', $12),
         ($13, $6, $7, 'Hidden parent', $14),
         ($15, $6, $7, 'Hidden reply', $16)`,
      [
        msgMention,
        ws.generalId,
        ws.member.id,
        seedAt + 10,
        msgMentionHidden,
        ws.hiddenId,
        ws.owner.id,
        seedAt + 11,
        msgParent,
        seedAt + 12,
        msgReply,
        seedAt + 13,
        msgHiddenParent,
        seedAt + 14,
        msgHiddenReply,
        seedAt + 15,
      ],
    );
    await client.query(
      `INSERT INTO mentions (id, user_id, message_id, channel_id, guild_id, author_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7), ($8, $9, $10, $11, $5, $12, $13)`,
      [
        ws.noteMentionRow,
        ws.owner.id,
        msgMention,
        ws.generalId,
        ws.guildId,
        ws.member.id,
        seedAt + 20,
        ws.noteHiddenMentionRow,
        ws.member.id,
        msgMentionHidden,
        ws.hiddenId,
        ws.owner.id,
        seedAt + 21,
      ],
    );
    await client.query(
      `INSERT INTO reply_alerts
         (id, user_id, message_id, parent_id, channel_id, guild_id, author_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $6, $14, $15)`,
      [
        ws.noteReplyRow,
        ws.owner.id,
        msgReply,
        msgParent,
        ws.generalId,
        ws.guildId,
        ws.member.id,
        seedAt + 30,
        ws.noteHiddenReplyRow,
        ws.member.id,
        msgHiddenReply,
        msgHiddenParent,
        ws.hiddenId,
        ws.owner.id,
        seedAt + 31,
      ],
    );
  }
  for (const key of [
    'noteMentionMsg',
    'noteReplyMsg',
    'noteMentionRow',
    'noteHiddenMentionRow',
    'noteReplyRow',
    'noteHiddenReplyRow',
  ]) {
    markIds(`<note-${key}>`, nodeWs[key], rustWs[key]);
    assert.match(nodeWs[key], UUID_RE, `<note-${key}> Node`);
  }

  await call('notification prefs signed out', 'GET', '/api/notification-prefs', {
    signedOut: true,
  });
  await call('notification prefs empty', 'GET', '/api/notification-prefs');
  await call('notification pref bad level', 'PUT', '/api/notification-prefs', {
    body: { guildId: nodeWs.guildId, level: 'loud' },
    nodeBody: { guildId: nodeWs.guildId, level: 'loud' },
    rustBody: { guildId: rustWs.guildId, level: 'loud' },
  });
  await call('notification pref missing server', 'PUT', '/api/notification-prefs', {
    body: { level: 'all' },
  });
  for (const [label, minutes] of [
    ['zero minutes', 0],
    ['too many minutes', 43201],
    ['fractional minutes', 1.5],
    ['text minutes', 'abc'],
  ]) {
    await call(`notification pref ${label}`, 'PUT', '/api/notification-prefs', {
      body: { guildId: 'placeholder', level: 'all', durationMinutes: minutes },
      nodeBody: { guildId: nodeWs.guildId, level: 'all', durationMinutes: minutes },
      rustBody: { guildId: rustWs.guildId, level: 'all', durationMinutes: minutes },
    });
  }
  await call('notification pref outsider', 'PUT', '/api/notification-prefs', {
    who: 'outsider',
    body: { guildId: 'placeholder', level: 'all' },
    nodeBody: { guildId: nodeWs.guildId, level: 'all' },
    rustBody: { guildId: rustWs.guildId, level: 'all' },
  });
  await call('notification pref unknown channel', 'PUT', '/api/notification-prefs', {
    body: { guildId: 'placeholder', channelId: crypto.randomUUID(), level: 'all' },
    nodeBody: {
      guildId: nodeWs.guildId,
      channelId: crypto.randomUUID(),
      level: 'all',
    },
    rustBody: {
      guildId: rustWs.guildId,
      channelId: crypto.randomUUID(),
      level: 'all',
    },
  });
  await call('notification pref member hidden channel', 'PUT', '/api/notification-prefs', {
    who: 'member',
    body: { guildId: 'placeholder', channelId: 'placeholder', level: 'all' },
    nodeBody: { guildId: nodeWs.guildId, channelId: nodeWs.hiddenId, level: 'all' },
    rustBody: { guildId: rustWs.guildId, channelId: rustWs.hiddenId, level: 'all' },
  });
  const prefGuild = await call('notification pref set server', 'PUT', '/api/notification-prefs', {
    body: { guildId: 'placeholder', level: 'mentions', durationMinutes: 30 },
    nodeBody: { guildId: nodeWs.guildId, level: 'mentions', durationMinutes: 30 },
    rustBody: { guildId: rustWs.guildId, level: 'mentions', durationMinutes: 30 },
  });
  assert.equal(prefGuild.node.body.level, 'mentions');
  assert.equal(prefGuild.rust.body.level, 'mentions');
  await call('notification pref set channel', 'PUT', '/api/notification-prefs', {
    body: { guildId: 'placeholder', channelId: 'placeholder', level: 'none' },
    nodeBody: { guildId: nodeWs.guildId, channelId: nodeWs.generalId, level: 'none' },
    rustBody: { guildId: rustWs.guildId, channelId: rustWs.generalId, level: 'none' },
  });
  await call('notification prefs list both', 'GET', '/api/notification-prefs');
  await call('notification prefs list member', 'GET', '/api/notification-prefs', {
    who: 'member',
  });
  await call('notification pref delete missing server', 'DELETE', '/api/notification-prefs');
  await call('notification pref delete channel', 'DELETE', (ws) =>
    `/api/notification-prefs?guildId=${ws.guildId}&channelId=${ws.generalId}`,
  );
  await call('notification pref delete server', 'DELETE', (ws) =>
    `/api/notification-prefs?guildId=${ws.guildId}`,
  );
  await call('notification prefs empty again', 'GET', '/api/notification-prefs');

  for (const label of ['mentions', 'replies']) {
    await call(`${label} signed out`, 'GET', `/api/${label}`, { signedOut: true });
    await call(`${label} read signed out`, 'POST', `/api/${label}/read`, {
      signedOut: true,
      body: {},
    });
  }
  const mentionsOwner = await call('mentions owner', 'GET', '/api/mentions');
  assert.equal(mentionsOwner.node.body.unread, 1, 'Node mention unread');
  assert.equal(mentionsOwner.rust.body.unread, 1, 'Rust mention unread');
  assert.equal(mentionsOwner.rust.body.mentions.length, 1, 'Rust mention count');
  assert.equal(mentionsOwner.rust.body.mentions[0].content, 'Please read this general mention');
  await call('mentions member hidden filtered', 'GET', '/api/mentions', { who: 'member' });
  await call('mentions read selected', 'POST', '/api/mentions/read', {
    body: { ids: ['not-a-uuid', 'placeholder'] },
    nodeBody: { ids: ['not-a-uuid', nodeWs.noteMentionRow, nodeWs.noteMentionRow] },
    rustBody: { ids: ['not-a-uuid', rustWs.noteMentionRow, rustWs.noteMentionRow] },
  });
  await call('mentions owner after selected read', 'GET', '/api/mentions');
  await call('mentions read all member', 'POST', '/api/mentions/read', {
    who: 'member',
    body: { ids: 'not-an-array' },
  });
  const repliesOwner = await call('replies owner', 'GET', '/api/replies');
  assert.equal(repliesOwner.node.body.unread, 1, 'Node reply unread');
  assert.equal(repliesOwner.rust.body.unread, 1, 'Rust reply unread');
  assert.equal(repliesOwner.rust.body.replies.length, 1, 'Rust reply count');
  assert.equal(repliesOwner.rust.body.replies[0].parentContent, 'Parent text for a reply');
  await call('replies member hidden filtered', 'GET', '/api/replies', { who: 'member' });
  await call('replies read selected', 'POST', '/api/replies/read', {
    body: { ids: ['placeholder'] },
    nodeBody: { ids: [nodeWs.noteReplyRow] },
    rustBody: { ids: [rustWs.noteReplyRow] },
  });
  await call('replies owner after read', 'GET', '/api/replies');
  await call('replies read all member', 'POST', '/api/replies/read', {
    who: 'member',
    body: { ids: [] },
  });
  console.log('ok  notification prefs, mentions and replies: Node and Rust match');
}

async function compareStageFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'stn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'str');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const otherFor = (side) => (side === 'node' ? rustWs : nodeWs);
  const UUID_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const stageNormalize = (value, side) => {
    const ws = wsFor(side);
    const other = otherFor(side);
    const base = messageNormalizeValue(ws, value);
    const pairs = [
      ['owner', other.owner],
      ['member', other.member],
      ['admin', other.admin],
      ['bot', other.bot],
      ['outsider', other.outsider],
    ];
    if (other.operator) pairs.push(['operator', other.operator]);
    if (other.target) pairs.push(['target', other.target]);
    const walk = (entry) => {
      if (Array.isArray(entry)) return entry.map(walk);
      if (entry && typeof entry === 'object') {
        const out = {};
        for (const [key, entryValue] of Object.entries(entry)) {
          const mapped = UUID_KEY_RE.test(key) ? (ws.known[key] ?? '<uuid>') : key;
          if (key === 'tag' && typeof entryValue === 'string' && /^\d{4}$/.test(entryValue)) {
            out[mapped] = '<tag>';
          } else {
            out[mapped] = walk(entryValue);
          }
        }
        return out;
      }
      if (typeof entry === 'string') {
        let text = entry;
        for (const [label, user] of pairs) {
          if (user?.username) text = text.split(user.username).join(`<username-${label}>`);
        }
        return text;
      }
      return entry;
    };
    return walk(base);
  };
  const call = (label, method, pathFn, options = {}) => {
    const {
      who = 'owner',
      body,
      nodeBody,
      rustBody,
      nodePath,
      rustPath,
      signedOut = false,
      nodeHeaders,
      rustHeaders,
      normalize,
      headersCheck,
    } = options;
    return compareSides(
      label,
      method,
      nodePath ?? (typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn),
      rustPath ?? (typeof pathFn === 'function' ? pathFn(rustWs) : pathFn),
      {
        nodeHeaders: { ...(signedOut ? {} : { cookie: nodeWs[who].cookie }), ...(nodeHeaders ?? {}) },
        rustHeaders: { ...(signedOut ? {} : { cookie: rustWs[who].cookie }), ...(rustHeaders ?? {}) },
        body,
        nodeBody,
        rustBody,
        headersCheck,
        normalize: normalize ?? stageNormalize,
      },
    );
  };
  const seedAt = Date.now() - 150_000;
  await client.query(
    `UPDATE guilds SET listed = FALSE, directory_blurb = 'A test server',
            directory_tags = ARRAY['gaming', 'tech']::text[]
      WHERE id = ANY($1::text[])`,
    [[nodeWs.guildId, rustWs.guildId]],
  );
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [ws.guildId, ws.member.id, seedAt],
    );
  }
  for (const [label, otherLabel] of [
    ['owner', 'owner'],
    ['member', 'member'],
    ['admin', 'admin'],
    ['bot', 'bot'],
    ['outsider', 'outsider'],
  ]) {
    nodeWs.known[rustWs[label].id] = `<${otherLabel}>`;
    rustWs.known[nodeWs[label].id] = `<${otherLabel}>`;
  }
  nodeWs.known[nodeWs.guildId] = '<guild>';
  nodeWs.known[rustWs.guildId] = '<guild>';
  rustWs.known[nodeWs.guildId] = '<guild>';
  rustWs.known[rustWs.guildId] = '<guild>';

  /* operator and target accounts for moderation flows */
  const operator = {
    id: crypto.randomUUID(),
    username: stageOperator,
    cookie: `cove_session=gf-stage-op-${stamp}`,
  };
  cleanupUsernames.push(stageOperator);
  const opAt = Date.now();
  await client.query(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        email, email_verified, plan, is_bot)
     VALUES ($1, $2, 'Stage Operator', 'x', '#223344', '1234', 'online', $3, $4, TRUE, 'free', FALSE)`,
    [operator.id, operator.username, opAt, `${operator.username}@example.test`],
  );
  await client.query(
    `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
     VALUES ($1, $2, $3, 'Stage browser', $3)`,
    [`gf-stage-op-${stamp}`, operator.id, opAt],
  );
  const target = {
    id: crypto.randomUUID(),
    username: `gftarget${crypto.randomBytes(4).toString('hex')}`,
    cookie: null,
  };
  cleanupUsernames.push(target.username);
  const targetAt = Date.now() - 60_000;
  await client.query(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        email, email_verified, plan, is_bot)
     VALUES ($1, $2, 'Stage Target', 'x', '#556677', '4321', 'online', $3, $4, TRUE, 'free', FALSE)`,
    [target.id, target.username, targetAt, `${target.username}@example.test`],
  );
  for (const ws of [nodeWs, rustWs]) {
    ws.operator = operator;
    ws.target = target;
    ws.known[operator.id] = '<operator>';
    ws.known[operator.username] = '<username-operator>';
    ws.known[target.id] = '<target>';
    ws.known[target.username] = '<username-target>';
  }

  /* bootstrap */
  await call('bootstrap signed out', 'GET', '/api/bootstrap', { signedOut: true });
  await call('bootstrap owner default', 'GET', '/api/bootstrap');
  await call('bootstrap owner no messages', 'GET', '/api/bootstrap?messages=0');
  await call('bootstrap owner channel', 'GET', (ws) => `/api/bootstrap?channel=${ws.generalId}`);
  await call('bootstrap member default', 'GET', '/api/bootstrap', { who: 'member' });

  /* guild extras: directory, settings, templates, welcome, events, onboarding */
  await client.query('UPDATE guilds SET listed = TRUE WHERE id = $1', [nodeWs.guildId]);
  await call('directory public', 'GET', '/api/directory', { signedOut: true });
  await call('directory public tag', 'GET', '/api/directory?tag=gaming', { signedOut: true });
  await call('directory public bad tag', 'GET', '/api/directory?tag=nope', { signedOut: true });
  await call('directory patch member forbidden', 'PATCH', (ws) =>
    `/api/guilds/${ws.guildId}/directory`,
    {
      who: 'member',
      body: { listed: true },
    },
  );
  await call('directory join unknown', 'POST', '/api/directory/placeholder/join', {
    who: 'outsider',
    nodePath: `/api/directory/${crypto.randomUUID()}/join`,
    rustPath: `/api/directory/${crypto.randomUUID()}/join`,
  });
  await client.query('UPDATE guilds SET listed = TRUE WHERE id = ANY($1::text[])', [
    [nodeWs.guildId, rustWs.guildId],
  ]);
  await call('directory join outsider', 'POST', (ws) => `/api/directory/${ws.guildId}/join`, {
    who: 'outsider',
  });
  await call('directory join member already in', 'POST', (ws) =>
    `/api/directory/${ws.guildId}/join`,
    { who: 'member' },
  );
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      `INSERT INTO guild_bans (guild_id, user_id, banned_by, reason, created_at)
       VALUES ($1, $2, $3, 'Stage ban', $4) ON CONFLICT DO NOTHING`,
      [ws.guildId, ws.admin.id, ws.owner.id, Date.now()],
    );
  }
  await call('directory join banned member', 'POST', (ws) => `/api/directory/${ws.guildId}/join`, {
    who: 'admin',
  });
  await call('directory patch owner', 'PATCH', (ws) => `/api/guilds/${ws.guildId}/directory`, {
    body: { listed: false, blurb: ' A test   server ', tags: ['Gaming', 'Nope', 'tech'] },
  });
  await call('directory after patch', 'GET', '/api/directory?tag=tech', { signedOut: true });
  await call('directory join unlisted', 'POST', (ws) => `/api/directory/${ws.guildId}/join`, {
    who: 'outsider',
  });
  await call('guild settings owner', 'GET', (ws) => `/api/guilds/${ws.guildId}/settings`);
  await call('guild settings member forbidden', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/settings`,
    { who: 'member' },
  );
  await call('guild invite delete existing', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/invites/${ws.inviteCode}`,
  );
  await call('guild invite delete again', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/invites/${ws.inviteCode}`,
  );
  await call('guild invite delete unknown', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/invites/0123456789abcdef`,
  );

  /* templates */
  await call('template create member forbidden', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/template`,
    { who: 'member', body: { name: 'Stage Template' } },
  );
  await call('template create bad name', 'POST', (ws) => `/api/guilds/${ws.guildId}/template`, {
    body: { name: '   ' },
  });
  const templateCreated = await call('template create owner', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/template`,
    { body: { name: 'Stage Template' } },
  );
  nodeWs.templateId = templateCreated.node.body.template.id;
  rustWs.templateId = templateCreated.rust.body.template.id;
  for (const ws of [nodeWs, rustWs]) ws.known[ws.templateId] = '<template>';
  await call('templates list owner', 'GET', '/api/templates');
  await call('template apply unknown', 'POST', '/api/templates/placeholder/apply', {
    nodePath: `/api/templates/${crypto.randomUUID()}/apply`,
    rustPath: `/api/templates/${crypto.randomUUID()}/apply`,
  });
  await call('template apply owner', 'POST', (ws) => `/api/templates/${ws.templateId}/apply`, {
    normalize: (value, side) => {
      const out = stageNormalize(value, side);
      if (out && out.guild) out.guild.iconColor = '<template-color>';
      return out;
    },
  });
  await call('templates list after apply', 'GET', '/api/templates');

  /* welcome and events */
  await call('welcome get owner', 'GET', (ws) => `/api/guilds/${ws.guildId}/welcome`);
  await call('welcome get member', 'GET', (ws) => `/api/guilds/${ws.guildId}/welcome`, {
    who: 'member',
  });
  await call('welcome set owner', 'PUT', (ws) => `/api/guilds/${ws.guildId}/welcome`, {
    body: { enabled: true, description: '  Read   this first ', channels: 'not-a-list' },
  });
  await call('welcome set valid', 'PUT', (ws) => `/api/guilds/${ws.guildId}/welcome`, {
    body: { enabled: true, description: '  Read   this first ', channels: 'placeholder' },
    nodeBody: {
      enabled: true,
      description: '  Read   this first ',
      channels: [{ channelId: nodeWs.generalId, description: ' Chat here ' }],
    },
    rustBody: {
      enabled: true,
      description: '  Read   this first ',
      channels: [{ channelId: rustWs.generalId, description: ' Chat here ' }],
    },
  });
  await call('welcome get after set', 'GET', (ws) => `/api/guilds/${ws.guildId}/welcome`);
  await call('events list owner', 'GET', (ws) => `/api/guilds/${ws.guildId}/events`);
  await call('events list member', 'GET', (ws) => `/api/guilds/${ws.guildId}/events`, {
    who: 'member',
  });
  await call('event create member forbidden', 'POST', (ws) => `/api/guilds/${ws.guildId}/events`, {
    who: 'member',
    body: { title: 'No permission', startsAt: 10, endsAt: 20, location: 'Here' },
  });
  await call('event create invalid', 'POST', (ws) => `/api/guilds/${ws.guildId}/events`, {
    body: { title: 'X', startsAt: 10, endsAt: 20, location: 'Here' },
  });
  const eventStart = Date.now() + 3_600_000;
  const eventEnd = eventStart + 3_600_000;
  const eventCreated = await call('event create owner', 'POST', (ws) => `/api/guilds/${ws.guildId}/events`, {
    nodeBody: {
      title: 'Stage game night',
      description: '  Bring   snacks ',
      location: 'Voice room',
      channelId: nodeWs.voiceId,
      startsAt: eventStart,
      endsAt: eventEnd,
    },
    rustBody: {
      title: 'Stage game night',
      description: '  Bring   snacks ',
      location: 'Voice room',
      channelId: rustWs.voiceId,
      startsAt: eventStart,
      endsAt: eventEnd,
    },
  });
  nodeWs.liveEventId = eventCreated.node.body.event.id;
  rustWs.liveEventId = eventCreated.rust.body.event.id;
  for (const ws of [nodeWs, rustWs]) ws.known[ws.liveEventId] = '<event-live>';
  await call('event patch member forbidden', 'PATCH', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}`,
    { who: 'member', body: { title: 'Nope' } },
  );
  await call('event patch owner', 'PATCH', (ws) => `/api/guilds/${ws.guildId}/events/${ws.liveEventId}`, {
    body: { title: 'Stage game night updated', location: '  Main   voice ' },
  });
  await call('event rsvp invalid', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}/rsvp`,
    { who: 'member', body: { status: 'maybe' } },
  );
  await call('event rsvp member going', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}/rsvp`,
    { who: 'member', body: { status: 'going' } },
  );
  await call('event rsvp owner interested', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}/rsvp`,
    { body: { status: 'interested' } },
  );
  await call('event list after rsvp owner', 'GET', (ws) => `/api/guilds/${ws.guildId}/events`);
  await call('event list after rsvp member', 'GET', (ws) => `/api/guilds/${ws.guildId}/events`, {
    who: 'member',
  });
  await call('event rsvp remove member', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}/rsvp`,
    { who: 'member' },
  );
  await call('event delete owner', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}`,
  );
  await call('event delete again', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/events/${ws.liveEventId}`,
  );

  /* onboarding rules, questions, settings, accept and review */
  await call('onboarding get owner', 'GET', (ws) => `/api/guilds/${ws.guildId}/onboarding`);
  await call('onboarding get member', 'GET', (ws) => `/api/guilds/${ws.guildId}/onboarding`, {
    who: 'member',
  });
  await call('onboarding rules member forbidden', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/rules`,
    { who: 'member', body: { rules: [{ title: 'Nope' }] } },
  );
  await call('onboarding rules empty rejected', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/rules`,
    { body: { rules: [] } },
  );
  await call('onboarding rules title required', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/rules`,
    { body: { rules: [{ title: '   ', description: 'x' }] } },
  );
  await call('onboarding rules owner', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/rules`,
    { body: { rules: [{ title: '  Be   kind ', description: '  No   mean words ' }] } },
  );
  await call('onboarding questions duplicate rejected', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/questions`,
    {
      body: {
        questions: [{ prompt: 'What do you like?', options: ['Chat', 'chat'] }],
      },
    },
  );
  await call('onboarding questions too few rejected', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/questions`,
    {
      body: { questions: [{ prompt: 'What do you like?', options: ['Chat'] }] },
    },
  );
  const questionsSet = await call('onboarding questions owner', 'PUT', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/questions`,
    {
      body: {
        questions: [
          { prompt: '  What   do you like? ', options: ['  Chat ', 'Games', 'Music'] },
        ],
      },
    },
  );
  nodeWs.questionId = questionsSet.node.body.questions[0].id;
  rustWs.questionId = questionsSet.rust.body.questions[0].id;
  for (const ws of [nodeWs, rustWs]) ws.known[ws.questionId] = '<question>';
  await call('onboarding get owner after edits', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding`,
  );
  await call('onboarding get member after edits', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding`,
    { who: 'member' },
  );
  await call('onboarding patch invalid boolean', 'PATCH', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding`,
    { body: {} },
  );
  await call('onboarding patch review without screening', 'PATCH', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding`,
    { body: { screeningEnabled: false, reviewEnabled: true } },
  );
  await call('onboarding patch review on', 'PATCH', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding`,
    { body: { reviewEnabled: true } },
  );
  await call('onboarding accept missing answer', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/accept`,
    { who: 'outsider', body: { answers: [] } },
  );
  await call('onboarding accept bad option', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/accept`,
    {
      who: 'outsider',
      nodeBody: { answers: [{ questionId: nodeWs.questionId, optionIndex: 9 }] },
      rustBody: { answers: [{ questionId: rustWs.questionId, optionIndex: 9 }] },
    },
  );
  await call('onboarding accept pending', 'POST', (ws) => `/api/guilds/${ws.guildId}/onboarding/accept`, {
    who: 'outsider',
    nodeBody: { answers: [{ questionId: nodeWs.questionId, optionIndex: 1 }] },
    rustBody: { answers: [{ questionId: rustWs.questionId, optionIndex: 1 }] },
  });
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'UPDATE guild_members SET pending_review = TRUE WHERE guild_id = $1 AND user_id = $2',
      [ws.guildId, ws.member.id],
    );
  }
  await call('onboarding review queue owner', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review`,
  );
  await call('onboarding review queue member forbidden', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review`,
    { who: 'member' },
  );
  await call('onboarding approve outsider', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review/${ws.outsider.id}/approve`,
  );
  await call('onboarding approve again', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review/${ws.outsider.id}/approve`,
  );
  await call('onboarding deny member', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review/${ws.member.id}/deny`,
  );
  await call('onboarding deny again', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review/${ws.member.id}/deny`,
  );
  await call('onboarding review queue after decisions', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding/review`,
  );
  await call('onboarding get outsider after approve', 'GET', (ws) =>
    `/api/guilds/${ws.guildId}/onboarding`,
    { who: 'outsider' },
  );

  /* moderation: contact, reports, admin tools */
  await call('contact signed out', 'POST', '/api/contact', { signedOut: true, body: {} });
  await call('contact bad topic', 'POST', '/api/contact', { body: { topic: 'nope', message: 'Long enough message' } });
  await call('contact short message', 'POST', '/api/contact', { body: { topic: 'security', message: 'short' } });
  await call('contact create owner', 'POST', '/api/contact', {
    body: { topic: 'security', message: '  A   private   note for the operator  ' },
  });
  await client.query('DELETE FROM contact_messages WHERE user_id = ANY($1::text[])', [
    [nodeWs.owner.id, rustWs.owner.id],
  ]);
  const contactId = crypto.randomUUID();
  await client.query(
    `INSERT INTO contact_messages (id, user_id, topic, message, created_at, handled)
     VALUES ($1, $2, 'security', 'A private note for the operator', $3, FALSE)`,
    [contactId, nodeWs.owner.id, Date.now() - 1_000],
  );
  await call('contact list non-operator', 'GET', '/api/contact');
  await call('contact list operator', 'GET', '/api/contact', { who: 'operator' });
  await call('contact patch non-operator', 'PATCH', `/api/contact/${contactId}`, {
    body: { handled: true },
  });
  await call('contact patch operator', 'PATCH', `/api/contact/${contactId}`, {
    who: 'operator',
    body: { handled: true },
  });
  await call('contact list operator handled', 'GET', '/api/contact', { who: 'operator' });

  const reportBody = (ws) => ({ reason: 'spam', note: '  Bad   note ', userId: ws.member.id });
  await call('report create invalid reason', 'POST', '/api/reports', {
    body: { reason: 'nope', userId: nodeWs.member.id },
  });
  await call('report create self', 'POST', '/api/reports', {
    nodeBody: { reason: 'spam', userId: nodeWs.owner.id },
    rustBody: { reason: 'spam', userId: rustWs.owner.id },
  });
  await call('report create owner', 'POST', '/api/reports', {
    nodeBody: reportBody(nodeWs),
    rustBody: reportBody(rustWs),
  });
  await call('report create duplicate', 'POST', '/api/reports', {
    nodeBody: reportBody(nodeWs),
    rustBody: reportBody(rustWs),
  });
  await call('reports mine owner', 'GET', '/api/reports/mine');
  await call('reports list non-operator', 'GET', '/api/reports');
  await client.query('DELETE FROM reports WHERE reporter_id = $1 OR reporter_id = $2', [
    nodeWs.owner.id,
    rustWs.owner.id,
  ]);
  await call('reports mine owner after cleanup', 'GET', '/api/reports/mine');
  const reportId = crypto.randomUUID();
  await client.query(
    `INSERT INTO reports
       (id, reporter_id, target_user_id, guild_id, reason, note, created_at, handled)
     VALUES ($1, $2, $3, $4, 'spam', 'A report note', $5, FALSE)`,
    [reportId, nodeWs.owner.id, nodeWs.member.id, nodeWs.guildId, Date.now() - 1_000],
  );
  await call('reports list operator', 'GET', '/api/reports', { who: 'operator' });
  await call('report patch non-operator', 'PATCH', `/api/reports/${reportId}`, {
    body: { handled: true },
  });
  await call('report patch unknown operator', 'PATCH', `/api/reports/${crypto.randomUUID()}`, {
    who: 'operator',
    body: { handled: true },
  });
  await call('report patch operator', 'PATCH', `/api/reports/${reportId}`, {
    who: 'operator',
    body: { handled: true, operatorNote: '  Reviewed   note ' },
  });
  await call('reports list operator handled', 'GET', '/api/reports', { who: 'operator' });

  await call('admin users non-operator', 'GET', '/api/admin/users');
  const adminUsersQuery = `/api/admin/users?q=${encodeURIComponent(target.username)}`;
  await call('admin users target operator', 'GET', adminUsersQuery, { who: 'operator' });
  await call('admin suspend non-operator', 'POST', `/api/admin/users/${target.id}/suspend`, {
    body: { reason: 'Stage reason', durationHours: 24 },
  });
  await call('admin suspend operator self', 'POST', '/api/admin/users/placeholder/suspend', {
    who: 'operator',
    nodePath: `/api/admin/users/${nodeWs.operator.id}/suspend`,
    rustPath: `/api/admin/users/${rustWs.operator.id}/suspend`,
    body: { reason: 'Stage reason', durationHours: 24 },
  });
  await call('admin suspend bot target', 'POST', '/api/admin/users/placeholder/suspend', {
    who: 'operator',
    nodePath: `/api/admin/users/${nodeWs.bot.id}/suspend`,
    rustPath: `/api/admin/users/${rustWs.bot.id}/suspend`,
    body: { reason: 'Stage reason', durationHours: 24 },
  });
  await call('admin suspend unknown', 'POST', '/api/admin/users/placeholder/suspend', {
    who: 'operator',
    nodePath: `/api/admin/users/${crypto.randomUUID()}/suspend`,
    rustPath: `/api/admin/users/${crypto.randomUUID()}/suspend`,
    body: { reason: 'Stage reason', durationHours: 24 },
  });
  await call('admin suspend missing reason', 'POST', `/api/admin/users/${target.id}/suspend`, {
    who: 'operator',
    body: { reason: '  ', durationHours: 24 },
  });
  await call('admin suspend target', 'POST', `/api/admin/users/${target.id}/suspend`, {
    who: 'operator',
    body: { reason: '  Stage   reason ', durationHours: 24 },
  });
  await call('admin users target suspended', 'GET', adminUsersQuery, { who: 'operator' });
  await call('admin unsuspend target', 'POST', `/api/admin/users/${target.id}/unsuspend`, {
    who: 'operator',
    body: {},
  });
  await call('admin unsuspend target again', 'POST', `/api/admin/users/${target.id}/unsuspend`, {
    who: 'operator',
    body: {},
  });
  await call('admin users target unsuspended', 'GET', adminUsersQuery, { who: 'operator' });

  for (const ws of [nodeWs, rustWs]) {
    ws.takedownMessageId = crypto.randomUUID();
    await client.query(
      `INSERT INTO messages (id, channel_id, author_id, content, created_at)
       VALUES ($1, $2, $3, 'Stage takedown message', $4)`,
      [ws.takedownMessageId, ws.generalId, ws.member.id, Date.now() - 500],
    );
    ws.takedownDmId = crypto.randomUUID();
    ws.takedownDmMessageId = crypto.randomUUID();
    await client.query(
      'INSERT INTO dms (id, user_a, user_b, is_group, created_at) VALUES ($1, $2, $3, FALSE, $4)',
      [ws.takedownDmId, ws.owner.id, ws.member.id, Date.now() - 500],
    );
    await client.query(
      `INSERT INTO dm_messages (id, dm_id, author_id, content, created_at)
       VALUES ($1, $2, $3, 'Stage DM takedown message', $4)`,
      [ws.takedownDmMessageId, ws.takedownDmId, ws.member.id, Date.now() - 500],
    );
  }
  await call('admin message delete non-operator', 'POST', (ws) =>
    `/api/admin/messages/${ws.takedownMessageId}/delete`,
    { body: { reason: 'Stage' } },
  );
  await call('admin message delete operator', 'POST', (ws) =>
    `/api/admin/messages/${ws.takedownMessageId}/delete`,
    { who: 'operator', body: { reason: '  Stage   reason ' } },
  );
  await call('admin message delete again', 'POST', (ws) =>
    `/api/admin/messages/${ws.takedownMessageId}/delete`,
    { who: 'operator', body: { reason: 'Stage' } },
  );
  await call('admin dm message delete non-operator', 'POST', (ws) =>
    `/api/admin/dm-messages/${ws.takedownDmMessageId}/delete`,
    { body: { reason: 'Stage' } },
  );
  await call('admin dm message delete operator', 'POST', (ws) =>
    `/api/admin/dm-messages/${ws.takedownDmMessageId}/delete`,
    { who: 'operator', body: { reason: '  Stage   reason ' } },
  );
  await call('admin dm message delete again', 'POST', (ws) =>
    `/api/admin/dm-messages/${ws.takedownDmMessageId}/delete`,
    { who: 'operator', body: { reason: 'Stage' } },
  );

  await client.query('UPDATE guilds SET listed = TRUE WHERE id = ANY($1::text[])', [
    [nodeWs.guildId, rustWs.guildId],
  ]);
  await call('admin directory non-operator', 'GET', '/api/admin/directory');
  await call('admin directory operator', 'GET', '/api/admin/directory', { who: 'operator' });
  await call('admin directory remove non-operator', 'POST', (ws) =>
    `/api/admin/directory/${ws.guildId}/remove`,
  );
  await call('admin directory remove operator', 'POST', (ws) =>
    `/api/admin/directory/${ws.guildId}/remove`,
    { who: 'operator' },
  );
  await call('admin directory remove again', 'POST', (ws) =>
    `/api/admin/directory/${ws.guildId}/remove`,
    { who: 'operator' },
  );
  await call('admin directory restore operator', 'POST', (ws) =>
    `/api/admin/directory/${ws.guildId}/restore`,
    { who: 'operator' },
  );
  await call('admin directory restore again', 'POST', (ws) =>
    `/api/admin/directory/${ws.guildId}/restore`,
    { who: 'operator' },
  );
  await call('admin directory unknown remove', 'POST', '/api/admin/directory/placeholder/remove', {
    who: 'operator',
    nodePath: `/api/admin/directory/${crypto.randomUUID()}/remove`,
    rustPath: `/api/admin/directory/${crypto.randomUUID()}/remove`,
  });
  await call('admin servers operator filtered', 'GET', '/api/admin/servers?q=Guild%20Workspace', {
    who: 'operator',
  });
  await call('admin users csv non-operator', 'GET', '/api/admin/users.csv');
  const csv = await Promise.all([
    rawRequest(nodePort, '/api/admin/users.csv', { headers: { cookie: nodeWs.operator.cookie } }),
    rawRequest(rustPort, '/api/admin/users.csv', { headers: { cookie: rustWs.operator.cookie } }),
  ]);
  for (const [side, answer] of [['Node', csv[0]], ['Rust', csv[1]]]) {
    const text = answer.body.toString('utf8');
    assert.equal(answer.status, 200, `${side} users csv status`);
    assert.match(String(answer.headers['content-type']), /text\/csv; charset=utf-8/i, `${side} users csv type`);
    assert.equal(answer.headers['content-disposition'], 'attachment; filename="cove-users.csv"', `${side} users csv disposition`);
    assert.ok(text.startsWith('username,display_name,joined_at,guilds,messages,two_factor'), `${side} users csv header`);
    assert.ok(text.includes(target.username), `${side} users csv target`);
  }
  console.log('ok  users.csv: Node and Rust match headers and include the target');
  await call('admin audit operator', 'GET', '/api/admin/audit', { who: 'operator' });

  /* bots: developer, directory, OAuth and bot token API */
  await call('bots list signed out', 'GET', '/api/bots', { signedOut: true });
  await call('bots list owner empty', 'GET', '/api/bots');
  const botTag = crypto.randomBytes(3).toString('hex');
  nodeWs.botUsername = `stagebotn${botTag}`;
  rustWs.botUsername = `stagebotr${botTag}`;
  for (const ws of [nodeWs, rustWs]) ws.known[ws.botUsername] = '<bot-username>';
  const botBody = (ws) => ({
    name: 'Stage Bot',
    username: ws.botUsername,
    scopes: ['read', 'write'],
  });
  await call('bot create official name rejected', 'POST', '/api/bots', {
    nodeBody: { name: 'Cove Helper', username: nodeWs.botUsername, scopes: ['read'] },
    rustBody: { name: 'Cove Helper', username: rustWs.botUsername, scopes: ['read'] },
  });
  await call('bot create bad scope rejected', 'POST', '/api/bots', {
    nodeBody: { name: 'Stage Bot', username: nodeWs.botUsername, scopes: ['admin'] },
    rustBody: { name: 'Stage Bot', username: rustWs.botUsername, scopes: ['admin'] },
  });
  const botCreated = await call('bot create owner', 'POST', '/api/bots', {
    nodeBody: botBody(nodeWs),
    rustBody: botBody(rustWs),
    normalize: (value, side) => {
      const out = stageNormalize(value, side);
      if (out && typeof out === 'object') {
        if (out.token) out.token = '<bot-token>';
        if (out.clientSecret) out.clientSecret = '<bot-secret>';
      }
      return out;
    },
  });
  for (const [side, ws, body] of [
    ['node', nodeWs, botCreated.node.body],
    ['rust', rustWs, botCreated.rust.body],
  ]) {
    ws.botId = body.bot.id;
    ws.botToken = body.token;
    ws.clientSecret = body.clientSecret;
    ws.known[ws.botId] = '<stage-bot>';
    ws.known[ws.botToken] = '<bot-token>';
    ws.known[ws.clientSecret] = '<bot-secret>';
    assert.ok(ws.botId && ws.botToken && ws.clientSecret, `${side} bot create fields`);
  }
  nodeWs.known[rustWs.botId] = '<stage-bot>';
  rustWs.known[nodeWs.botId] = '<stage-bot>';
  nodeWs.known[rustWs.botUsername] = '<bot-username>';
  rustWs.known[nodeWs.botUsername] = '<bot-username>';
  await call('bot create duplicate username rejected', 'POST', '/api/bots', {
    nodeBody: botBody(nodeWs),
    rustBody: botBody(rustWs),
  });
  await call('bots list owner with bot', 'GET', '/api/bots');
  await call('bot patch owner', 'PATCH', (ws) => `/api/bots/${ws.botId}`, {
    body: { displayName: 'Stage Bot Renamed', bio: '  Runs   stage checks ' },
  });
  await call('bot patch official name rejected', 'PATCH', (ws) => `/api/bots/${ws.botId}`, {
    body: { displayName: 'Cove Support' },
  });
  const botTokenRotated = await call('bot token rotate owner', 'POST', (ws) =>
    `/api/bots/${ws.botId}/token`,
    {
    normalize: (value, side) => {
      const out = stageNormalize(value, side);
      if (out && out.token) out.token = '<bot-token>';
      return out;
    },
  });
  for (const [ws, body] of [
    [nodeWs, botTokenRotated.node.body],
    [rustWs, botTokenRotated.rust.body],
  ]) {
    ws.oldBotToken = ws.botToken;
    ws.botToken = body.token;
    ws.known[ws.botToken] = '<bot-token>';
  }
  await call('bot token old rejected', 'GET', '/api/bot/me', {
    signedOut: true,
    nodeHeaders: { authorization: `Bearer ${nodeWs.oldBotToken}` },
    rustHeaders: { authorization: `Bearer ${rustWs.oldBotToken}` },
  });
  await call('bot token missing rejected', 'GET', '/api/bot/me', { signedOut: true });
  await call('bot oauth member not owner', 'PATCH', (ws) => `/api/bots/${ws.botId}/oauth`, {
    who: 'member',
    body: { redirectUris: ['https://example.test/callback'] },
  });
  await call('bot oauth bad uri rejected', 'PATCH', (ws) => `/api/bots/${ws.botId}/oauth`, {
    body: { redirectUris: ['http://example.test/callback'] },
  });
  await call('bot oauth not list rejected', 'PATCH', (ws) => `/api/bots/${ws.botId}/oauth`, {
    body: { redirectUris: 'https://example.test/callback' },
  });
  await call('bot oauth owner', 'PATCH', (ws) => `/api/bots/${ws.botId}/oauth`, {
    body: { redirectUris: ['https://example.test/callback'] },
  });
  const botSecretRotated = await call('bot secret rotate owner', 'POST', (ws) =>
    `/api/bots/${ws.botId}/secret`,
    {
    normalize: (value, side) => {
      const out = stageNormalize(value, side);
      if (out && out.clientSecret) out.clientSecret = '<bot-secret>';
      return out;
    },
  });
  for (const [ws, body] of [
    [nodeWs, botSecretRotated.node.body],
    [rustWs, botSecretRotated.rust.body],
  ]) {
    ws.clientSecret = body.clientSecret;
    ws.known[ws.clientSecret] = '<bot-secret>';
  }
  await call('bot intents invalid rejected', 'PATCH', (ws) => `/api/bots/${ws.botId}/intents`, {
    body: { intents: 7 },
  });
  await call('bot intents owner', 'PATCH', (ws) => `/api/bots/${ws.botId}/intents`, {
    body: { intents: 1 },
  });
  await call('bot servers add owner', 'POST', (ws) => `/api/bots/${ws.botId}/servers`, {
    body: { guildId: nodeWs.guildId },
    rustBody: { guildId: rustWs.guildId },
  });
  await call('bot servers add again', 'POST', (ws) => `/api/bots/${ws.botId}/servers`, {
    nodeBody: { guildId: nodeWs.guildId },
    rustBody: { guildId: rustWs.guildId },
  });
  await call('bots list owner with server', 'GET', '/api/bots');
  await call('bot servers remove owner', 'DELETE', (ws) =>
    `/api/bots/${ws.botId}/servers/${ws.guildId}`,
  );
  await call('bot servers remove again', 'DELETE', (ws) =>
    `/api/bots/${ws.botId}/servers/${ws.guildId}`,
  );
  await call('bot servers add back', 'POST', (ws) => `/api/bots/${ws.botId}/servers`, {
    nodeBody: { guildId: nodeWs.guildId },
    rustBody: { guildId: rustWs.guildId },
  });
  const botAuth = (ws) => ({ authorization: `Bearer ${ws.botToken}` });
  await call('bot token me', 'GET', '/api/bot/me', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token commands empty', 'GET', '/api/bot/commands', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token commands invalid', 'PUT', '/api/bot/commands', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
    body: { commands: [{ name: 'bad name!', description: 'Bad' }] },
  });
  await call('bot token commands put', 'PUT', '/api/bot/commands', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
    body: {
      commands: [
        { name: 'ping', description: '  Check   the bot ' },
        { name: 'roll', description: 'Roll dice', options: [] },
      ],
    },
  });
  await call('bot token commands list', 'GET', '/api/bot/commands', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token intents invalid', 'PUT', '/api/bot/intents', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
    body: { intents: -1 },
  });
  await call('bot token intents put', 'PUT', '/api/bot/intents', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
    body: { intents: 3 },
  });
  await call('bot token guilds', 'GET', '/api/bot/guilds', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token channels', 'GET', (ws) => `/api/bot/guilds/${ws.guildId}/channels`, {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token messages empty', 'GET', (ws) => `/api/bot/channels/${ws.generalId}/messages`, {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token send empty rejected', 'POST', (ws) => `/api/bot/channels/${ws.generalId}/messages`, {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
    body: { content: '   ' },
  });
  await call('bot token send message', 'POST', (ws) => `/api/bot/channels/${ws.generalId}/messages`, {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
    body: { content: '  Hello   from the stage bot ' },
  });
  await call('bot token messages list', 'GET', (ws) => `/api/bot/channels/${ws.generalId}/messages`, {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });
  await call('bot token messages voice rejected', 'GET', (ws) => `/api/bot/channels/${ws.voiceId}/messages`, {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });

  /* bot directory and listings */
  await call('bot directory public empty', 'GET', '/api/bots/directory', { signedOut: true });
  await call('bot listings owner before list', 'GET', '/api/bots/listing');
  await call('bot listing description required', 'PATCH', (ws) => `/api/bots/${ws.botId}/listing`, {
    body: { listed: true },
  });
  await call('bot listing owner', 'PATCH', (ws) => `/api/bots/${ws.botId}/listing`, {
    body: { listed: true, description: '  A   stage bot for checks ' },
  });
  await call('bot listings owner listed', 'GET', '/api/bots/listing');
  await call('bot directory public listed', 'GET', '/api/bots/directory', { signedOut: true });
  await call('bot listing member not owner', 'PATCH', (ws) => `/api/bots/${ws.botId}/listing`, {
    who: 'member',
    body: { listed: false },
  });

  /* bot OAuth authorize and token exchange */
  const authorizeQuery = (ws, extra = '') =>
    `/api/oauth2/authorize?client_id=${ws.botId}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&response_type=code&scope=${encodeURIComponent('bot commands')}&guild_id=${ws.guildId}&state=stage${extra}`;
  await call('oauth authorize missing client', 'GET', '/api/oauth2/authorize', { who: 'owner' });
  await call('oauth authorize unknown bot', 'GET', '/api/oauth2/authorize/client', {
    nodePath: `/api/oauth2/authorize?client_id=${crypto.randomUUID()}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&response_type=code&scope=bot`,
    rustPath: `/api/oauth2/authorize?client_id=${crypto.randomUUID()}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&response_type=code&scope=bot`,
  });
  await call('oauth authorize bad redirect', 'GET', (ws) =>
    `/api/oauth2/authorize?client_id=${ws.botId}&redirect_uri=${encodeURIComponent('https://evil.test/cb')}&response_type=code&scope=bot`,
  );
  await call('oauth authorize bad scope', 'GET', (ws) =>
    `/api/oauth2/authorize?client_id=${ws.botId}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&response_type=code&scope=admin`,
  );
  await call('oauth authorize bad response type', 'GET', (ws) =>
    `/api/oauth2/authorize?client_id=${ws.botId}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&response_type=token&scope=bot`,
  );
  await call('oauth authorize unmanaged guild', 'GET', (ws) =>
    `/api/oauth2/authorize?client_id=${ws.botId}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&response_type=code&scope=bot&guild_id=${crypto.randomUUID()}`,
  );
  await call('oauth authorize info', 'GET', (ws) => authorizeQuery(ws));
  await call('oauth authorize member missing scopes', 'GET', '/api/oauth2/authorize?scope=bot', {
    who: 'member',
  });
  const authorizeBody = (ws) => ({
    clientId: ws.botId,
    redirectUri: 'https://example.test/callback',
    responseType: 'code',
    scopes: ['bot', 'commands'],
    guildId: ws.guildId,
    state: 'stage',
  });
  const normalizedAuthorize = (value, side) => {
    const out = stageNormalize(value, side);
    if (out && typeof out.redirectUrl === 'string') {
      out.redirectUrl = out.redirectUrl.replace(/code=[^&]+/, 'code=<oauth-code>');
    }
    return out;
  };
  const firstAuthorize = await call('oauth authorize post', 'POST', '/api/oauth2/authorize', {
    nodeBody: authorizeBody(nodeWs),
    rustBody: authorizeBody(rustWs),
    normalize: normalizedAuthorize,
  });
  const secondAuthorize = await call('oauth authorize post again', 'POST', '/api/oauth2/authorize', {
    nodeBody: authorizeBody(nodeWs),
    rustBody: authorizeBody(rustWs),
    normalize: normalizedAuthorize,
  });
  for (const [side, ws, body] of [
    ['node', nodeWs, secondAuthorize.node.body],
    ['rust', rustWs, secondAuthorize.rust.body],
  ]) {
    const match = /[?&]code=([^&]+)/.exec(String(body.redirectUrl ?? ''));
    assert.ok(match, `${side} oauth redirect code`);
    ws.oauthCode = decodeURIComponent(match[1]);
    assert.ok(firstAuthorize[side].body.redirectUrl.includes('state=stage'), `${side} oauth state`);
  }
  const exchange = async (port, ws, code, secret = ws.clientSecret) => {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://example.test/callback',
      client_id: ws.botId,
      client_secret: secret,
    }).toString();
    return rawRequest(port, '/api/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
  };
  const exchangeBoth = async (label, codeFor, secretFor = (ws) => ws.clientSecret) => {
    const [nodeAnswer, rustAnswer] = await Promise.all([
      exchange(nodePort, nodeWs, codeFor(nodeWs), secretFor(nodeWs)),
      exchange(rustPort, rustWs, codeFor(rustWs), secretFor(rustWs)),
    ]);
    assert.equal(rustAnswer.status, nodeAnswer.status, `${label}: status`);
    const nodeBody = JSON.parse(nodeAnswer.body.toString('utf8'));
    const rustBody = JSON.parse(rustAnswer.body.toString('utf8'));
    const shape = (body) => {
      if (typeof body.access_token === 'string') body.access_token = '<oauth-token>';
      return body;
    };
    assert.deepEqual(shape(rustBody), shape(nodeBody), `${label}: Rust JSON differs from Node`);
    console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
    return { node: nodeBody, rust: rustBody };
  };
  await exchangeBoth('oauth token bad secret', (ws) => ws.oauthCode, () => 'wrong');
  await exchangeBoth('oauth token bad code', () => 'cove_oc_not_a_real_code');
  await exchangeBoth('oauth token exchange', (ws) => ws.oauthCode);
  await exchangeBoth('oauth token code reused', (ws) => ws.oauthCode);
  await call('oauth token bad credentials', 'POST', '/api/oauth2/token', {
    body: { client_id: 'nope', client_secret: 'nope' },
  });

  await call('bot delete non-owner', 'DELETE', (ws) => `/api/bots/${ws.botId}`, {
    who: 'member',
  });
  await call('bot delete owner', 'DELETE', (ws) => `/api/bots/${ws.botId}`);
  await call('bot delete again', 'DELETE', (ws) => `/api/bots/${ws.botId}`);
  await call('bots list owner after delete', 'GET', '/api/bots');
  await call('bot directory public after delete', 'GET', '/api/bots/directory', { signedOut: true });
  await call('bot token after delete', 'GET', '/api/bot/me', {
    signedOut: true,
    nodeHeaders: botAuth(nodeWs),
    rustHeaders: botAuth(rustWs),
  });

  /* destructive admin server delete last */
  await call('admin server delete non-operator', 'POST', (ws) =>
    `/api/admin/servers/${ws.guildId}/delete`,
    { body: { reason: 'Stage cleanup' } },
  );
  await call('admin server delete missing reason', 'POST', (ws) =>
    `/api/admin/servers/${ws.guildId}/delete`,
    { who: 'operator', body: { reason: ' ' } },
  );
  await call('admin server delete unknown', 'POST', '/api/admin/servers/placeholder/delete', {
    who: 'operator',
    nodePath: `/api/admin/servers/${crypto.randomUUID()}/delete`,
    rustPath: `/api/admin/servers/${crypto.randomUUID()}/delete`,
    body: { reason: 'Stage cleanup' },
  });
  await call('admin server delete operator', 'POST', (ws) =>
    `/api/admin/servers/${ws.guildId}/delete`,
    { who: 'operator', body: { reason: '  Stage   cleanup ' } },
  );
  console.log('ok  bootstrap, guild extras, moderation, bots and OAuth: Node and Rust match');
}

async function compareRemainingFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'rnn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'rnr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const otherFor = (side) => (side === 'node' ? rustWs : nodeWs);
  const UUID_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const operator = { username: stageOperator, cookie: `cove_session=gf-stage-op-${stamp}` };
  const operatorRow = await client.query('SELECT id FROM users WHERE username = $1', [stageOperator]);
  const operatorId = operatorRow.rows[0]?.id ?? null;
  const remainingNormalize = (value, side) => {
    const ws = wsFor(side);
    const other = otherFor(side);
    const base = messageNormalizeValue(ws, value);
    const otherUsers = [
      ['owner', other.owner],
      ['member', other.member],
      ['admin', other.admin],
      ['bot', other.bot],
      ['outsider', other.outsider],
      ['accept-user', other.acceptUser],
    ];
    const walk = (entry) => {
      if (Array.isArray(entry)) return entry.map(walk);
      if (entry && typeof entry === 'object') {
        const out = {};
        for (const [key, entryValue] of Object.entries(entry)) {
          const mapped = UUID_KEY_RE.test(key) ? (ws.known[key] ?? '<uuid>') : key;
          if (key === 'exportedAt' && typeof entryValue === 'string') out[mapped] = '<timestamp>';
          else if (key === 'email' && typeof entryValue === 'string') out[mapped] = '<email>';
          else if (
            key === 'url' &&
            typeof entryValue === 'string' &&
            /^\/api\/webhooks\//.test(entryValue)
          ) {
            out[mapped] = '/api/webhooks/<webhook>/<token>';
          } else {
            out[mapped] = walk(entryValue);
          }
        }
        return out;
      }
      if (typeof entry === 'string') {
        let text = entry;
        for (const [label, user] of otherUsers) {
          if (user?.username) text = text.split(user.username).join(`<username-${label}>`);
        }
        if (/^\/api\/webhooks\/[0-9a-f-]{36}\/[A-Za-z0-9_-]+$/i.test(text)) {
          return '/api/webhooks/<webhook>/<token>';
        }
        return text;
      }
      return entry;
    };
    return walk(base);
  };
  const call = (label, method, pathFn, options = {}) => {
    const {
      who = 'owner',
      body,
      nodeBody,
      rustBody,
      nodePath,
      rustPath,
      signedOut = false,
      normalize,
    } = options;
    return compareSides(
      label,
      method,
      nodePath ?? (typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn),
      rustPath ?? (typeof pathFn === 'function' ? pathFn(rustWs) : pathFn),
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: normalize ?? remainingNormalize,
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_KEY_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_KEY_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
    nodeWs[label] = nodeValue;
    rustWs[label] = rustValue;
  };
  const tag = crypto.randomBytes(3).toString('hex');
  const deletePassword = 'RustParityPass!234';
  const deletePrepared = crypto.createHash('sha256').update(deletePassword, 'utf8').digest('base64');
  const deleteHash = `sha256$${bcrypt.hashSync(deletePrepared, 4)}`;
  const makeTempUser = async (ws, key, extras = {}) => {
    const id = crypto.randomUUID();
    const username = `rn${key}${tag}${crypto.randomBytes(2).toString('hex')}`;
    const token = `rn-token-${key}-${stamp}-${tag}-${crypto.randomBytes(3).toString('hex')}`;
    const email = extras.email ?? `${username}@example.test`;
    cleanupUsernames.push(username);
    await client.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
          email, email_verified, plan, is_bot)
       VALUES ($1, $2, $3, $4, '#334455', '1234', 'online', $5, $6, TRUE, 'free', FALSE)`,
      [id, username, `User ${key}`, deleteHash, Date.now(), email],
    );
    await client.query(
      `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
       VALUES ($1, $2, $3, 'Remaining browser', $3)`,
      [token, id, Date.now()],
    );
    ws[key] = { id, username, email, cookie: `cove_session=${token}` };
    ws.known[id] = `<${key}>`;
    ws.known[username] = `<username-${key}>`;
    return ws[key];
  };

  for (const ws of [nodeWs, rustWs]) {
    ws.operator = operator;
    if (operatorId) ws.known[operatorId] = '<operator>';
    const acceptedAt = Date.now() - 120_000;
    for (const who of ['owner', 'member']) {
      await client.query(
        `INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [ws.guildId, ws[who].id, acceptedAt],
      );
    }
    await client.query(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), ws.owner.id, ws.member.id, Date.now()],
    );
    await makeTempUser(ws, 'deleteUser');
    await makeTempUser(ws, 'acceptUser', {
      email: `invitee-${ws === nodeWs ? 'node' : 'rust'}-${tag}@example.test`,
    });
    ws.ownedUser = await makeTempUser(ws, 'ownedUser');
    ws.ownedGuildId = crypto.randomUUID();
    await client.query(
      `INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
       VALUES ($1, 'Delete Guard Guild', '#445566', $2, $3)`,
      [ws.ownedGuildId, ws.ownedUser.id, Date.now()],
    );
  }
  for (const [label] of [['owner'], ['member'], ['admin'], ['bot'], ['outsider']]) {
    nodeWs.known[rustWs[label].id] = `<${label}>`;
    rustWs.known[nodeWs[label].id] = `<${label}>`;
  }

  /* operator metrics */
  const today = new Date().toISOString().slice(0, 10);
  for (const [name, count] of [
    ['visit', 11],
    ['signup', 5],
    ['first_message', 2],
    ['active', 4],
    ['invite', 1],
  ]) {
    await client.query(
      `INSERT INTO metrics_daily (day, name, count) VALUES ($1, $2, $3)
       ON CONFLICT (day, name) DO UPDATE SET count = EXCLUDED.count`,
      [today, name, count],
    );
  }
  await call('metrics signed out', 'GET', '/api/admin/metrics', { signedOut: true });
  await call('metrics non-operator', 'GET', '/api/admin/metrics');
  await call('metrics operator default', 'GET', '/api/admin/metrics', { who: 'operator' });
  await call('metrics operator days', 'GET', '/api/admin/metrics?days=7', { who: 'operator' });
  await call('metrics operator bad days', 'GET', '/api/admin/metrics?days=abc', { who: 'operator' });
  await call('metrics operator clamp high', 'GET', '/api/admin/metrics?days=1000', {
    who: 'operator',
  });

  /* link preview validation and image guard */
  await call('link preview signed out', 'GET', '/api/link-preview?url=https%3A%2F%2Fexample.com', {
    signedOut: true,
  });
  await call('link preview missing', 'GET', '/api/link-preview');
  await call('link preview too long', 'GET', `/api/link-preview?url=${'x'.repeat(2049)}`);
  await call('link preview bad scheme', 'GET', '/api/link-preview?url=ftp%3A%2F%2Fexample.com%2Ffile');
  await call('link preview private host', 'GET', '/api/link-preview?url=http%3A%2F%2F127.0.0.1%2F');
  await call(
    'link preview sign-in URL',
    'GET',
    '/api/link-preview?url=https%3A%2F%2Fuser%3Apass%40example.com%2F',
  );
  await call('link preview nonstandard port', 'GET', '/api/link-preview?url=https%3A%2F%2Fexample.com%3A9999%2F');
  await call('link preview image missing', 'GET', '/api/link-preview/image');
  await call(
    'link preview image too long',
    'GET',
    `/api/link-preview/image?url=${'x'.repeat(2049)}`,
  );
  await call(
    'link preview image private',
    'GET',
    '/api/link-preview/image?url=http%3A%2F%2F127.0.0.1%2Fpic.png',
  );

  /* channel message forwarding */
  const sourceMessage = await call('forward source message', 'POST', (ws) =>
    `/api/channels/${ws.generalId}/messages`,
    { body: { content: 'Forward source text' } },
  );
  markIds('<forward-source>', sourceMessage.node.body.message.id, sourceMessage.rust.body.message.id);
  nodeWs.forwardSource = sourceMessage.node.body.message.id;
  rustWs.forwardSource = sourceMessage.rust.body.message.id;
  await call('forward signed out', 'POST', '/api/messages/placeholder/forward', {
    signedOut: true,
    nodePath: `/api/messages/${nodeWs.forwardSource}/forward`,
    rustPath: `/api/messages/${rustWs.forwardSource}/forward`,
    body: { channelId: 'x' },
  });
  await call('forward non-uuid message', 'POST', '/api/messages/nope/forward', {
    body: { channelId: 'x' },
  });
  await call('forward unknown message', 'POST', '/api/messages/placeholder/forward', {
    nodePath: `/api/messages/${crypto.randomUUID()}/forward`,
    rustPath: `/api/messages/${crypto.randomUUID()}/forward`,
    body: { channelId: 'x' },
  });
  await call('forward missing target', 'POST', (ws) => `/api/messages/${ws.forwardSource}/forward`, {
    body: {},
  });
  await call('forward voice target', 'POST', (ws) => `/api/messages/${ws.forwardSource}/forward`, {
    nodeBody: { channelId: nodeWs.voiceId },
    rustBody: { channelId: rustWs.voiceId },
  });
  await call('forward unknown target', 'POST', (ws) => `/api/messages/${ws.forwardSource}/forward`, {
    nodeBody: { channelId: crypto.randomUUID() },
    rustBody: { channelId: crypto.randomUUID() },
  });
  const forwarded = await call('forward success', 'POST', (ws) => `/api/messages/${ws.forwardSource}/forward`, {
    nodeBody: { channelId: nodeWs.welcomeId },
    rustBody: { channelId: rustWs.welcomeId },
  });
  markIds('<forward-target>', forwarded.node.body.message.id, forwarded.rust.body.message.id);

  /* SFU disabled */
  await call('sfu signed out', 'POST', '/api/channels/placeholder/voice/sfu-token', {
    signedOut: true,
    nodePath: `/api/channels/${nodeWs.voiceId}/voice/sfu-token`,
    rustPath: `/api/channels/${rustWs.voiceId}/voice/sfu-token`,
  });
  await call('sfu disabled', 'POST', (ws) => `/api/channels/${ws.voiceId}/voice/sfu-token`);

  /* webhooks */
  await call('webhooks signed out', 'GET', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    signedOut: true,
  });
  await call('webhooks member forbidden', 'GET', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    who: 'member',
  });
  await call('webhooks owner empty', 'GET', (ws) => `/api/guilds/${ws.guildId}/webhooks`);
  await call('webhook create member forbidden', 'POST', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    who: 'member',
    nodeBody: { name: 'Hook', channelId: nodeWs.generalId },
    rustBody: { name: 'Hook', channelId: rustWs.generalId },
  });
  await call('webhook create missing name', 'POST', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    nodeBody: { name: '   ', channelId: nodeWs.generalId },
    rustBody: { name: '   ', channelId: rustWs.generalId },
  });
  await call('webhook create bad channel', 'POST', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    body: { name: 'Hook', channelId: 'nope' },
  });
  await call('webhook create voice channel', 'POST', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    nodeBody: { name: 'Hook', channelId: nodeWs.voiceId },
    rustBody: { name: 'Hook', channelId: rustWs.voiceId },
  });
  const webhookCreated = await call('webhook create owner', 'POST', (ws) => `/api/guilds/${ws.guildId}/webhooks`, {
    nodeBody: { name: '  Deploy   Bot ', channelId: nodeWs.generalId },
    rustBody: { name: '  Deploy   Bot ', channelId: rustWs.generalId },
  });
  for (const [side, answer] of [['node', webhookCreated.node], ['rust', webhookCreated.rust]]) {
    const ws = wsFor(side);
    ws.webhookId = answer.body.webhook.id;
    ws.webhookPath = answer.body.url;
    ws.webhookPathOld = answer.body.url;
    ws.known[ws.webhookId] = '<webhook>';
  }
  await call('webhooks list owner', 'GET', (ws) => `/api/guilds/${ws.guildId}/webhooks`);
  const webhookRotated = await call('webhook rotated', 'POST', (ws) =>
    `/api/guilds/${ws.guildId}/webhooks/${ws.webhookId}/rotate`,
  );
  for (const [side, answer] of [['node', webhookRotated.node], ['rust', webhookRotated.rust]]) {
    wsFor(side).webhookPath = answer.body.url;
  }
  await call('webhook old url rejected', 'POST', '/api/webhooks/placeholder', {
    signedOut: true,
    nodePath: nodeWs.webhookPathOld,
    rustPath: rustWs.webhookPathOld,
    body: { content: 'x' },
  });
  await call('webhook bad token', 'POST', '/api/webhooks/placeholder', {
    signedOut: true,
    nodePath: `/api/webhooks/${nodeWs.webhookId}/${'a'.repeat(32)}`,
    rustPath: `/api/webhooks/${rustWs.webhookId}/${'a'.repeat(32)}`,
    body: { content: 'x' },
  });
  await call('webhook empty content', 'POST', (ws) => ws.webhookPath, {
    signedOut: true,
    body: {},
  });
  const webhookPosted = await call('webhook post message', 'POST', (ws) => ws.webhookPath, {
    signedOut: true,
    body: { content: '  Webhook   hello ', username: '  Hook   Name  ' },
  });
  markIds('<webhook-message>', webhookPosted.node.body.message.id, webhookPosted.rust.body.message.id);
  nodeWs.webhookMessage = webhookPosted.node.body.message.id;
  rustWs.webhookMessage = webhookPosted.rust.body.message.id;
  await call('webhook edit message', 'PATCH', (ws) => `${ws.webhookPath}/messages/${ws.webhookMessage}`, {
    signedOut: true,
    body: { content: '  Webhook   edited ' },
  });
  await call('webhook delete message', 'DELETE', (ws) => `${ws.webhookPath}/messages/${ws.webhookMessage}`, {
    signedOut: true,
  });
  await call('webhook delete owner', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/webhooks/${ws.webhookId}`);
  await call('webhook delete again', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/webhooks/${ws.webhookId}`);
  await call('webhooks list after delete', 'GET', (ws) => `/api/guilds/${ws.guildId}/webhooks`);

  /* email invitations */
  await call('email invites signed out', 'GET', (ws) => `/api/guilds/${ws.guildId}/email-invites`, {
    signedOut: true,
  });
  await call('email invites member forbidden', 'GET', (ws) => `/api/guilds/${ws.guildId}/email-invites`, {
    who: 'member',
  });
  await call('email invites owner empty', 'GET', (ws) => `/api/guilds/${ws.guildId}/email-invites`);
  await call('email invite create mail unset', 'POST', (ws) => `/api/guilds/${ws.guildId}/email-invites`, {
    body: { email: 'invitee@example.test' },
  });
  for (const ws of [nodeWs, rustWs]) {
    ws.emailInviteId = crypto.randomUUID();
    ws.emailInviteSecondId = crypto.randomUUID();
    ws.emailInviteCode = crypto.randomBytes(12).toString('hex');
    ws.emailInviteUsedCode = crypto.randomBytes(12).toString('hex');
    const base = Date.now() - 60_000;
    await client.query(
      `INSERT INTO email_invites (id, guild_id, email, code, invited_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6), ($7, $2, $3, $8, $5, $9)`,
      [
        ws.emailInviteId,
        ws.guildId,
        ws.acceptUser.email,
        ws.emailInviteCode,
        ws.owner.id,
        base,
        ws.emailInviteSecondId,
        ws.emailInviteUsedCode,
        base + 1000,
      ],
    );
  }
  await call('email invites owner list', 'GET', (ws) => `/api/guilds/${ws.guildId}/email-invites`);
  await call('email invite preview signed out', 'GET', (ws) => `/api/invite-email/${ws.emailInviteCode}`, {
    signedOut: true,
  });
  await call('email invite preview bad code', 'GET', '/api/invite-email/zz');
  await call('email invite preview unknown', 'GET', '/api/invite-email/aaaaaaaaaaaaaaaaaaaaaaaa');
  await call('email invite accept signed out', 'POST', (ws) => `/api/invite-email/${ws.emailInviteCode}/accept`, {
    signedOut: true,
  });
  await call('email invite accept wrong account', 'POST', (ws) => `/api/invite-email/${ws.emailInviteCode}/accept`, {
    who: 'member',
  });
  await call('email invite accept success', 'POST', (ws) => `/api/invite-email/${ws.emailInviteCode}/accept`, {
    who: 'acceptUser',
  });
  await call('email invite accept already member', 'POST', (ws) => `/api/invite-email/${ws.emailInviteCode}/accept`, {
    who: 'acceptUser',
  });
  await call('email invite preview after accept', 'GET', (ws) => `/api/invite-email/${ws.emailInviteCode}`);
  await call('email invites owner list after accept', 'GET', (ws) => `/api/guilds/${ws.guildId}/email-invites`);
  await call('email invite delete member forbidden', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/email-invites/${ws.emailInviteSecondId}`, {
    who: 'member',
  });
  await call('email invite delete used guarded', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/email-invites/${ws.emailInviteId}`);
  await call('email invite delete pending', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/email-invites/${ws.emailInviteSecondId}`);
  await call('email invite delete again', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/email-invites/${ws.emailInviteSecondId}`);
  await call('email invites owner list final', 'GET', (ws) => `/api/guilds/${ws.guildId}/email-invites`);

  /* billing with Stripe unset */
  await call('billing signed out', 'GET', '/api/billing', { signedOut: true });
  await call('billing summary', 'GET', '/api/billing');
  await call('billing checkout bad plan', 'POST', '/api/billing/checkout', {
    body: { plan: 'gold', acceptTerms: true },
  });
  await call('billing checkout terms required', 'POST', '/api/billing/checkout', {
    body: { plan: 'plus' },
  });
  await call('billing checkout unset', 'POST', '/api/billing/checkout', {
    body: { plan: 'plus', acceptTerms: true },
  });
  await call('billing portal unset', 'POST', '/api/billing/portal');
  await call('billing confirm missing', 'POST', '/api/billing/confirm', { body: {} });
  await call('billing confirm unset', 'POST', '/api/billing/confirm', {
    body: { sessionId: 'cs_test_parity' },
  });
  await call('billing donation confirm missing', 'POST', '/api/billing/donation/confirm', { body: {} });
  await call('billing donation confirm unset', 'POST', '/api/billing/donation/confirm', {
    body: { sessionId: 'cs_test_parity' },
  });
  await call('billing donate bad amount', 'POST', '/api/billing/donate', {
    body: { amountCents: 50 },
  });
  await call('billing donate unset', 'POST', '/api/billing/donate', {
    body: { amountCents: 500 },
  });

  /* hangouts */
  await call('hangouts signed out', 'GET', '/api/hangouts', { signedOut: true });
  await call('hangouts owner empty', 'GET', '/api/hangouts');
  await call('hangout create empty name', 'POST', '/api/hangouts', {
    body: { name: '  ', memberIds: ['x'] },
  });
  await call('hangout create no members', 'POST', '/api/hangouts', {
    body: { name: 'Friday', memberIds: [] },
  });
  await call('hangout create self', 'POST', '/api/hangouts', {
    nodeBody: { name: 'Friday', memberIds: [nodeWs.owner.id] },
    rustBody: { name: 'Friday', memberIds: [rustWs.owner.id] },
  });
  await call('hangout create non-friend', 'POST', '/api/hangouts', {
    nodeBody: { name: 'Friday', memberIds: [nodeWs.admin.id] },
    rustBody: { name: 'Friday', memberIds: [rustWs.admin.id] },
  });
  const hangoutCreated = await call('hangout create owner', 'POST', '/api/hangouts', {
    nodeBody: { name: '  Friday   Night ', memberIds: [nodeWs.member.id] },
    rustBody: { name: '  Friday   Night ', memberIds: [rustWs.member.id] },
  });
  markIds('<hangout>', hangoutCreated.node.body.hangout.id, hangoutCreated.rust.body.hangout.id);
  nodeWs.hangoutId = hangoutCreated.node.body.hangout.id;
  rustWs.hangoutId = hangoutCreated.rust.body.hangout.id;
  await call('hangouts owner list', 'GET', '/api/hangouts');
  await call('hangouts member list', 'GET', '/api/hangouts', { who: 'member' });
  await call('hangout create bad id', 'POST', '/api/hangouts', {
    who: 'admin',
    body: { name: 'Friday', memberIds: ['nope'] },
  });
  await call('hangout create unknown', 'POST', '/api/hangouts', {
    who: 'admin',
    body: { name: 'Friday', memberIds: [crypto.randomUUID()] },
  });
  await call('hangout messages stranger', 'GET', (ws) => `/api/hangouts/${ws.hangoutId}/messages`, {
    who: 'outsider',
  });
  await call('hangout messages empty', 'GET', (ws) => `/api/hangouts/${ws.hangoutId}/messages`);
  await call('hangout send empty', 'POST', (ws) => `/api/hangouts/${ws.hangoutId}/messages`, {
    body: { content: '  ' },
  });
  await call('hangout send owner', 'POST', (ws) => `/api/hangouts/${ws.hangoutId}/messages`, {
    body: { content: '  Hello   hangout ' },
  });
  await call('hangout send member', 'POST', (ws) => `/api/hangouts/${ws.hangoutId}/messages`, {
    who: 'member',
    body: { content: 'Reply here' },
  });
  await call('hangout messages list', 'GET', (ws) => `/api/hangouts/${ws.hangoutId}/messages`);
  await call('hangout messages member list', 'GET', (ws) => `/api/hangouts/${ws.hangoutId}/messages`, {
    who: 'member',
  });

  /* Discord import validation */
  await call('discord preview signed out', 'POST', '/api/import/discord/preview', {
    signedOut: true,
    body: {},
  });
  await call('discord preview missing', 'POST', '/api/import/discord/preview', { body: {} });
  await call('discord preview bad guild', 'POST', '/api/import/discord/preview', {
    body: { guildId: '123', token: 'bot.token.for.a.test.server' },
  });
  await call('discord preview bad token', 'POST', '/api/import/discord/preview', {
    body: { guildId: '123456789012345678', token: 'short' },
  });
  await call('discord import signed out', 'POST', '/api/import/discord', { signedOut: true, body: {} });
  await call('discord import missing', 'POST', '/api/import/discord', { body: {} });
  await call('discord import bad token', 'POST', '/api/import/discord', {
    body: { guildId: '123456789012345678', token: 'short' },
  });

  /* privacy export and delete guards */
  await call('privacy export signed out', 'GET', '/api/account/export', { signedOut: true });
  await call('privacy export owner', 'GET', '/api/account/export');
  await call('privacy export member', 'GET', '/api/account/export', { who: 'member' });
  await call('privacy delete signed out', 'DELETE', '/api/account', {
    signedOut: true,
    body: { password: 'x', confirm: 'DELETE' },
  });
  await call('privacy delete operator protected', 'DELETE', '/api/account', {
    who: 'operator',
    body: { password: deletePassword, confirm: 'DELETE' },
  });
  await call('privacy delete wrong password', 'DELETE', '/api/account', {
    who: 'deleteUser',
    body: { password: 'wrong-password', confirm: 'DELETE' },
  });
  await call('privacy delete confirm missing', 'DELETE', '/api/account', {
    who: 'deleteUser',
    body: { password: deletePassword },
  });
  await call('privacy delete owned server guard', 'DELETE', '/api/account', {
    who: 'ownedUser',
    body: { password: deletePassword, confirm: 'DELETE' },
  });
  await call('privacy delete account', 'DELETE', '/api/account', {
    who: 'deleteUser',
    body: { password: deletePassword, confirm: 'DELETE' },
  });
  await call('privacy delete account again', 'DELETE', '/api/account', {
    who: 'deleteUser',
    body: { password: deletePassword, confirm: 'DELETE' },
  });
  for (const ws of [nodeWs, rustWs]) {
    const gone = await client.query('SELECT 1 FROM users WHERE id = $1', [ws.deleteUser.id]);
    assert.equal(gone.rowCount, 0, 'deleted account row is gone');
    await client.query('DELETE FROM guilds WHERE id = $1', [ws.ownedGuildId]);
  }

  /* raw Stripe webhook when unset */
  const [nodeStripe, rustStripe] = await Promise.all([
    rawRequest(nodePort, '/api/stripe/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
    rawRequest(rustPort, '/api/stripe/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  ]);
  assert.equal(rustStripe.status, nodeStripe.status, 'stripe webhook unset status');
  assert.deepEqual(
    JSON.parse(rustStripe.body.toString('utf8')),
    JSON.parse(nodeStripe.body.toString('utf8')),
    'stripe webhook unset body',
  );
  console.log(`ok  stripe webhook unset: Node and Rust match (status ${nodeStripe.status})`);
  console.log('ok  remaining routes: Node and Rust match');
}

async function compareConfiguredNewFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'cgn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'cgr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const tag = crypto.randomBytes(3).toString('hex');
  for (const ws of [nodeWs, rustWs]) {
    const id = crypto.randomUUID();
    ws.stageId = id;
    ws.known[id] = '<channel-stage>';
    await client.query(
      `INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
       VALUES ($1, $2, 'stage', 'stage', '', 5, $3)`,
      [id, ws.guildId, Date.now()],
    );
    for (const who of ['owner', 'member']) {
      await client.query(
        `INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [ws.guildId, ws[who].id, Date.now() - 60_000],
      );
    }
  }
  const sfuNormalize = (value, side) => {
    const ws = wsFor(side);
    const out = messageNormalizeValue(ws, value);
    if (out && typeof out === 'object' && !Array.isArray(out)) {
      if (typeof out.token === 'string') out.token = '<jwt>';
      if ('expiresAt' in out) out.expiresAt = '<timestamp>';
      if (out.room === `channel:${ws.voiceId}`) out.room = 'channel:<channel-voice>';
      else if (out.room === `channel:${ws.stageId}`) out.room = 'channel:<channel-stage>';
    }
    return out;
  };
  const sfuCall = (label, wsKey, who = 'owner') =>
    compareSides(
      label,
      'POST',
      `/api/channels/${nodeWs[wsKey]}/voice/sfu-token`,
      `/api/channels/${rustWs[wsKey]}/voice/sfu-token`,
      {
        nodeHeaders: { cookie: nodeWs[who].cookie },
        rustHeaders: { cookie: rustWs[who].cookie },
        normalize: sfuNormalize,
      },
    );
  const voiceToken = await sfuCall('sfu voice token configured', 'voiceId');
  const stageToken = await sfuCall('sfu stage token configured', 'stageId');
  const memberToken = await sfuCall('sfu member voice token configured', 'voiceId', 'member');
  const decodePayload = (answer) =>
    JSON.parse(Buffer.from(answer.token.split('.')[1], 'base64url').toString('utf8'));
  for (const [label, answer, canPublish, role, displayName] of [
    ['Node voice', voiceToken.node.body, true, 'speaker', 'User o'],
    ['Rust voice', voiceToken.rust.body, true, 'speaker', 'User o'],
    ['Node member', memberToken.node.body, true, 'speaker', 'User m'],
    ['Rust member', memberToken.rust.body, true, 'speaker', 'User m'],
    ['Node stage', stageToken.node.body, false, 'listener', 'User o'],
    ['Rust stage', stageToken.rust.body, false, 'listener', 'User o'],
  ]) {
    assert.equal(answer.enabled, true, `${label}: enabled`);
    assert.equal(answer.canPublish, canPublish, `${label}: canPublish`);
    assert.equal(answer.url, 'https://sfu.example.test', `${label}: sfu url`);
    const payload = decodePayload(answer);
    assert.equal(payload.iss, 'parity-key', `${label}: issuer`);
    assert.equal(payload.video.canPublish, canPublish, `${label}: video canPublish`);
    assert.equal(payload.video.roomJoin, true, `${label}: video roomJoin`);
    assert.equal(payload.video.canSubscribe, true, `${label}: video canSubscribe`);
    const metadata = JSON.parse(payload.metadata);
    assert.equal(metadata.role, role, `${label}: metadata role`);
    assert.equal(metadata.displayName, displayName, `${label}: metadata name`);
  }
  console.log('ok  sfu configured tokens: Node and Rust match');

  const webhookSecret = 'whsec_parity';
  const sign = (body) => {
    const at = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac('sha256', webhookSecret).update(`${at}.${body}`).digest('hex');
    return `t=${at},v1=${signature}`;
  };
  const stripeBoth = async (label, body, signature) => {
    const headers = { 'content-type': 'application/json' };
    if (signature) headers['stripe-signature'] = signature;
    const [nodeAnswer, rustAnswer] = await Promise.all([
      rawRequest(nodePort, '/api/stripe/webhook', { method: 'POST', headers, body }),
      rawRequest(rustPort, '/api/stripe/webhook', { method: 'POST', headers, body }),
    ]);
    assert.equal(rustAnswer.status, nodeAnswer.status, `${label}: status`);
    assert.deepEqual(
      JSON.parse(rustAnswer.body.toString('utf8')),
      JSON.parse(nodeAnswer.body.toString('utf8')),
      `${label}: body`,
    );
    console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
  };
  await stripeBoth('stripe webhook missing signature', '{}');
  await stripeBoth('stripe webhook bad signature', '{"id":"evt_bad"}', 't=1,v1=deadbeef');
  await stripeBoth('stripe webhook malformed event', '{bad', sign('{bad'));
  await stripeBoth('stripe webhook missing event id', '{"type":"test.parity"}', sign('{"type":"test.parity"}'));
  const eventId = `evt_parity_${stamp}_${tag}`;
  const eventBody = JSON.stringify({ id: eventId, type: 'test.parity', data: { object: {} } });
  await stripeBoth('stripe webhook accepted event', eventBody, sign(eventBody));
  await stripeBoth('stripe webhook duplicate event', eventBody, sign(eventBody));
  console.log('ok  configured Stripe webhook and SFU flows: Node and Rust match');
}

async function compareMessageFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'msgn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'msgr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false, normalize: custom } =
      options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: custom ?? ((value, side) => messageNormalizeValue(wsFor(side), value)),
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
  };
  const markMessage = (key, result) => {
    markIds(`<msg-${key}>`, result.node.body.message.id, result.rust.body.message.id);
    nodeWs[`msg${key}`] = result.node.body.message.id;
    rustWs[`msg${key}`] = result.rust.body.message.id;
  };
  const channelPath = (key, suffix = '') => (ws) => `/api/channels/${ws[key]}${suffix}`;
  const messagePath = (key, suffix = '') => (ws) => `/api/messages/${ws[key]}${suffix}`;
  const sendPath = (key = 'generalId') => channelPath(key, '/messages');
  const sendCall = async (label, pathFn, options = {}) => {
    await pause();
    return call(label, 'POST', pathFn, options);
  };
  const seedNow = Date.now();
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [ws.guildId, ws.member.id, seedNow],
    );
  }
  const addMedia = async (ws, owner, kind, mime, size, label) => {
    const id = crypto.randomUUID();
    await client.query(
      'INSERT INTO media (id, owner_id, kind, mime, size, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, owner.id, kind, mime, size, seedNow],
    );
    ws.known[`/api/media/${id}`] = label;
    return id;
  };
  for (const ws of [nodeWs, rustWs]) {
    ws.img1 = await addMedia(ws, ws.member, 'message', 'image/png', 10, '<url-msg-img1>');
    ws.img2 = await addMedia(ws, ws.member, 'message', 'video/mp4', 25, '<url-msg-img2>');
    ws.ownerMedia = await addMedia(ws, ws.owner, 'message', 'image/png', 10, '<url-msg-owner>');
    ws.pdfMedia = await addMedia(ws, ws.member, 'message', 'application/pdf', 12, '<url-msg-pdf>');
  }
  const seededAt = Date.now() - 120_000;
  for (const ws of [nodeWs, rustWs]) {
    ws.forumPost = crypto.randomUUID();
    ws.forumLocked = crypto.randomUUID();
    ws.forumLockedReply = crypto.randomUUID();
    await client.query(
      "INSERT INTO messages (id, channel_id, author_id, content, created_at, forum_title) VALUES ($1, $2, $3, 'Forum post body', $4, 'Help me')",
      [ws.forumPost, ws.forumId, ws.owner.id, seededAt],
    );
    await client.query(
      "INSERT INTO messages (id, channel_id, author_id, content, created_at, forum_title, forum_locked) VALUES ($1, $2, $3, 'Locked post body', $4, 'Locked post', TRUE)",
      [ws.forumLocked, ws.forumId, ws.owner.id, seededAt + 1],
    );
    await client.query(
      "INSERT INTO messages (id, channel_id, author_id, content, created_at, parent_id) VALUES ($1, $2, $3, 'Locked reply', $4, $5)",
      [ws.forumLockedReply, ws.forumId, ws.owner.id, seededAt + 2, ws.forumLocked],
    );
  }
  markIds('<forum-post>', nodeWs.forumPost, rustWs.forumPost);
  markIds('<forum-locked>', nodeWs.forumLocked, rustWs.forumLocked);
  markIds('<forum-locked-reply>', nodeWs.forumLockedReply, rustWs.forumLockedReply);
  for (const ws of [nodeWs, rustWs]) {
    const base = Date.now();
    const rules = [
      ['Bad word', 'keyword', 'forbidden', 5, 'block', null],
      ['Warn word', 'keyword', 'warnword', 5, 'alert', null],
      ['Timeout word', 'keyword', 'timeoutword', 5, 'timeout', 60],
    ];
    for (let index = 0; index < rules.length; index += 1) {
      const [name, kind, words, threshold, action, timeout] = rules[index];
      await client.query(
        'INSERT INTO guild_automod_rules (id, guild_id, name, kind, words, threshold, action, timeout_minutes, enabled, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10)',
        [
          crypto.randomUUID(),
          ws.guildId,
          name,
          kind,
          words,
          threshold,
          action,
          timeout,
          ws.owner.id,
          base + index,
        ],
      );
    }
  }
  await call('messages signed out', 'GET', sendPath(), { signedOut: true });
  const emptyOwner = await call('messages owner empty', 'GET', sendPath());
  for (const [side, body] of [
    ['Node', emptyOwner.node.body],
    ['Rust', emptyOwner.rust.body],
  ]) {
    assert.deepEqual(body.messages, [], `${side} empty messages`);
    assert.equal(body.hasMore, false, `${side} empty hasMore`);
    assert.equal(body.canSend, true, `${side} owner canSend`);
    assert.equal(body.canCreatePolls, true, `${side} owner canCreatePolls`);
    assert.equal(body.canPin, true, `${side} owner canPin`);
    assert.equal(body.canManageMessages, true, `${side} owner canManage`);
  }
  const emptyMember = await call('messages member empty', 'GET', sendPath(), { who: 'member' });
  for (const [side, body] of [
    ['Node', emptyMember.node.body],
    ['Rust', emptyMember.rust.body],
  ]) {
    assert.equal(body.canSend, true, `${side} member canSend`);
    assert.equal(body.canCreatePolls, true, `${side} member canCreatePolls`);
    assert.equal(body.canPin, false, `${side} member canPin`);
    assert.equal(body.canManageMessages, false, `${side} member canManage`);
  }
  const hiddenMember = await call('messages hidden member', 'GET', sendPath('hiddenId'), {
    who: 'member',
  });
  assert.equal(hiddenMember.rust.body.error, 'Channel not found.');
  await call('messages hidden owner', 'GET', sendPath('hiddenId'));
  await call('messages unknown channel', 'GET', `/api/channels/${crypto.randomUUID()}/messages`);
  await call('channel access owner', 'GET', channelPath('generalId', '/access'));
  const accessMember = await call('channel access member', 'GET', channelPath('generalId', '/access'), {
    who: 'member',
  });
  assert.deepEqual(accessMember.rust.body, {
    canSend: true,
    canCreatePolls: true,
    canPin: false,
    canManageMessages: false,
  });
  await call('channel access hidden member', 'GET', channelPath('hiddenId', '/access'), {
    who: 'member',
  });
  await call('channel access unknown', 'GET', `/api/channels/${crypto.randomUUID()}/access`);

  const sendErrors = [
    ['message send signed out', sendPath(), { signedOut: true, body: { content: 'Hi' } }],
    ['message send outsider', sendPath(), { who: 'outsider', body: { content: 'Hi' } }],
    ['message send voice channel', sendPath('voiceId'), { body: { content: 'Hi' } }],
    [
      'message send forum without reply',
      sendPath('forumId'),
      { body: { content: 'Hi' } },
    ],
    ['message send empty', sendPath(), { who: 'member', body: { content: '   ' } }],
    [
      'message send too long',
      sendPath(),
      { who: 'member', body: { content: 'a'.repeat(4001) } },
    ],
    [
      'message send too many files',
      sendPath(),
      { who: 'member', body: { content: 'files', mediaIds: [1, 2, 3, 4, 5, 6] } },
    ],
    [
      'message send bad media id',
      sendPath(),
      { who: 'member', body: { mediaId: 'not-a-uuid' } },
    ],
    [
      'message send not own media',
      sendPath(),
      {
        who: 'member',
        nodeBody: { mediaId: nodeWs.ownerMedia },
        rustBody: { mediaId: rustWs.ownerMedia },
      },
    ],
    [
      'message send pdf upload',
      sendPath(),
      { who: 'member', nodeBody: { mediaId: nodeWs.pdfMedia }, rustBody: { mediaId: rustWs.pdfMedia } },
    ],
    [
      'message send bad sticker id',
      sendPath(),
      { who: 'member', body: { stickerId: 'nope' } },
    ],
    [
      'message send sticker with content',
      sendPath(),
      {
        who: 'member',
        nodeBody: { content: 'Hi', stickerId: nodeWs.stickerId },
        rustBody: { content: 'Hi', stickerId: rustWs.stickerId },
      },
    ],
    [
      'message send sticker not in server',
      sendPath(),
      { who: 'member', body: { stickerId: crypto.randomUUID() } },
    ],
    [
      'message send bad gif url',
      sendPath(),
      { body: { gif: 'https://example.com/a.gif' } },
    ],
  ];
  for (const [label, pathFn, options] of sendErrors) {
    await sendCall(label, pathFn, options);
  }
  const voiceError = await sendCall('message send voice error text', sendPath('voiceId'), {
    body: { content: 'Hi' },
  });
  assert.equal(voiceError.rust.body.error, 'You can only write in text or forum channels.');
  const emptyError = await sendCall('message send empty error text', sendPath(), {
    who: 'member',
    body: { content: '   ' },
  });
  assert.equal(emptyError.rust.body.error, 'Message is empty.');
  const pdfError = await sendCall('message send pdf error text', sendPath(), {
    who: 'member',
    nodeBody: { mediaId: nodeWs.pdfMedia },
    rustBody: { mediaId: rustWs.pdfMedia },
  });
  assert.equal(pdfError.rust.body.error, 'That upload cannot go in a message.');
  const gifError = await sendCall('message send gif error text', sendPath(), {
    body: { gif: 'https://example.com/a.gif' },
  });
  assert.equal(gifError.rust.body.error, 'That GIF link is not from Giphy.');
  const imgResult = await sendCall('message send image media', sendPath(), {
    who: 'member',
    nodeBody: { mediaId: nodeWs.img1 },
    rustBody: { mediaId: rustWs.img1 },
  });
  markMessage('Image', imgResult);
  for (const [side, body] of [
    ['Node', imgResult.node.body.message],
    ['Rust', imgResult.rust.body.message],
  ]) {
    assert.equal(body.mediaType, 'image', `${side} image mediaType`);
    assert.equal(body.mediaName, null, `${side} image mediaName`);
    assert.equal(body.mediaSize, 10, `${side} image mediaSize`);
    assert.equal(body.attachments.length, 1, `${side} image attachments`);
    assert.equal(body.attachments[0].type, 'image', `${side} image attachment type`);
    assert.equal(body.attachments[0].name, null, `${side} image attachment name`);
    assert.equal(body.attachments[0].size, 10, `${side} image attachment size`);
    assert.ok(body.mediaUrl.startsWith('/api/media/'), `${side} image mediaUrl`);
  }
  const ownerMessage = await sendCall('message send owner text', sendPath(), {
    body: { content: '  Hello general  ' },
  });
  markMessage('Owner', ownerMessage);
  for (const [side, body] of [
    ['Node', ownerMessage.node.body.message],
    ['Rust', ownerMessage.rust.body.message],
  ]) {
    assert.equal(body.content, 'Hello general', `${side} owner content`);
    assert.deepEqual(body.reactions, {}, `${side} owner reactions`);
    assert.equal(body.replyTo, null, `${side} owner replyTo`);
    assert.equal(body.replyCount, 0, `${side} owner replyCount`);
    assert.equal(body.pinned, false, `${side} owner pinned`);
    assert.deepEqual(body.attachments, [], `${side} owner attachments`);
    assert.deepEqual(body.embeds, [], `${side} owner embeds`);
    assert.deepEqual(body.components, [], `${side} owner components`);
    assert.equal(body.webhook, null, `${side} owner webhook`);
    assert.equal(body.forwardedFrom, null, `${side} owner forwarded`);
    assert.deepEqual(body.forumTags, [], `${side} owner forumTags`);
    assert.equal(body.editedAt, null, `${side} owner editedAt`);
    assert.equal(body.stickerId, null, `${side} owner stickerId`);
    assert.ok(body.createdAt > 0, `${side} owner createdAt`);
  }
  const multiResult = await sendCall('message send multi media emoji', sendPath(), {
    who: 'member',
    nodeBody: { content: 'Two files and :wave:', mediaIds: [nodeWs.img1, nodeWs.img2, nodeWs.img1] },
    rustBody: { content: 'Two files and :wave:', mediaIds: [rustWs.img1, rustWs.img2, rustWs.img1] },
  });
  markMessage('Multi', multiResult);
  for (const [side, body] of [
    ['Node', multiResult.node.body.message],
    ['Rust', multiResult.rust.body.message],
  ]) {
    assert.equal(body.content, 'Two files and :wave:', `${side} multi content`);
    assert.equal(body.attachments.length, 2, `${side} multi attachments`);
    assert.equal(body.attachments[0].type, 'image', `${side} multi first type`);
    assert.equal(body.attachments[1].type, 'video', `${side} multi second type`);
    assert.equal(body.attachments[1].size, 25, `${side} multi second size`);
    assert.equal(body.mediaType, 'image', `${side} multi mediaType`);
    assert.equal(body.mediaSize, 10, `${side} multi mediaSize`);
  }
  const stickerResult = await sendCall('message send sticker', sendPath(), {
    who: 'member',
    nodeBody: { stickerId: nodeWs.stickerId },
    rustBody: { stickerId: rustWs.stickerId },
  });
  markMessage('Sticker', stickerResult);
  for (const [side, body] of [
    ['Node', stickerResult.node.body.message],
    ['Rust', stickerResult.rust.body.message],
  ]) {
    assert.equal(body.stickerId !== null, true, `${side} sticker id set`);
    assert.equal(body.mediaType, 'image', `${side} sticker mediaType`);
    assert.equal(body.attachments.length, 1, `${side} sticker attachments`);
    assert.equal(body.attachments[0].type, 'image', `${side} sticker attachment type`);
    assert.equal(body.attachments[0].size, 10, `${side} sticker attachment size`);
  }
  const owner2 = await sendCall('message send owner second', sendPath(), {
    body: { content: 'Owner second' },
  });
  markMessage('Owner2', owner2);
  nodeWs.cursor = owner2.node.body.message.createdAt + 1;
  rustWs.cursor = owner2.rust.body.message.createdAt + 1;
  const replyResult = await sendCall('message send reply', sendPath(), {
    who: 'member',
    nodeBody: { content: 'A reply', replyTo: nodeWs.msgOwner },
    rustBody: { content: 'A reply', replyTo: rustWs.msgOwner },
  });
  markMessage('Reply', replyResult);
  for (const [side, body] of [
    ['Node', replyResult.node.body.message],
    ['Rust', replyResult.rust.body.message],
  ]) {
    assert.equal(body.replyTo.authorName, 'User o', `${side} reply authorName`);
    assert.equal(body.replyTo.content, 'Hello general', `${side} reply parent content`);
    assert.equal(body.replyCount, 0, `${side} reply count`);
  }
  const replySticker = await sendCall('message send reply to sticker', sendPath(), {
    who: 'member',
    nodeBody: { content: 'Nice sticker', replyTo: nodeWs.msgSticker },
    rustBody: { content: 'Nice sticker', replyTo: rustWs.msgSticker },
  });
  markMessage('ReplySticker', replySticker);
  for (const [side, body] of [
    ['Node', replySticker.node.body.message],
    ['Rust', replySticker.rust.body.message],
  ]) {
    assert.equal(body.replyTo.authorName, 'User m', `${side} sticker reply authorName`);
    assert.equal(body.replyTo.content, 'Sticker', `${side} sticker reply content`);
  }
  const forumReply = await sendCall('message send forum reply', sendPath('forumId'), {
    nodeBody: { content: 'Forum reply', replyTo: nodeWs.forumPost },
    rustBody: { content: 'Forum reply', replyTo: rustWs.forumPost },
  });
  markMessage('ForumReply', forumReply);
  for (const [side, body] of [
    ['Node', forumReply.node.body.message],
    ['Rust', forumReply.rust.body.message],
  ]) {
    assert.equal(body.replyTo.authorName, 'User o', `${side} forum reply parent`);
    assert.equal(body.replyTo.content, 'Forum post body', `${side} forum reply content`);
  }
  const lockedReply = await sendCall('message send locked forum reply', sendPath('forumId'), {
    nodeBody: { content: 'Nope', replyTo: nodeWs.forumLocked },
    rustBody: { content: 'Nope', replyTo: rustWs.forumLocked },
  });
  assert.equal(lockedReply.rust.body.error, 'This forum post is locked.');
  const replyToReply = await sendCall('message send forum reply to reply', sendPath('forumId'), {
    who: 'member',
    nodeBody: { content: 'Nope', replyTo: nodeWs.msgForumReply },
    rustBody: { content: 'Nope', replyTo: rustWs.msgForumReply },
  });
  assert.equal(replyToReply.rust.body.error, 'Replies go to a forum post, not another reply.');
  const crossReply = await sendCall('message send cross channel reply', sendPath(), {
    who: 'member',
    nodeBody: { content: 'Nope', replyTo: nodeWs.forumPost },
    rustBody: { content: 'Nope', replyTo: rustWs.forumPost },
  });
  assert.equal(crossReply.rust.body.error, 'You can only reply to a message in this channel.');
  await sendCall('message send unknown reply', sendPath(), {
    who: 'member',
    body: { content: 'Nope', replyTo: crypto.randomUUID() },
  });
  const mentionResult = await sendCall('message send mention', sendPath(), {
    who: 'member',
    nodeBody: { content: `hi @${nodeWs.owner.username} there` },
    rustBody: { content: `hi @${rustWs.owner.username} there` },
  });
  markMessage('Mention', mentionResult);
  const everyoneError = await sendCall('message send everyone denied', sendPath(), {
    who: 'member',
    body: { content: '@everyone hi' },
  });
  assert.equal(everyoneError.rust.body.error, 'You cannot ping everyone in this server.');
  nodeWs.fixedId = crypto.randomUUID();
  rustWs.fixedId = crypto.randomUUID();
  const fixedSend = await sendCall('message send requested id', sendPath(), {
    who: 'member',
    nodeBody: { id: nodeWs.fixedId, content: 'Once' },
    rustBody: { id: rustWs.fixedId, content: 'Once' },
  });
  markIds('<msg-Fixed>', fixedSend.node.body.message.id, fixedSend.rust.body.message.id);
  nodeWs.msgFixed = nodeWs.fixedId;
  rustWs.msgFixed = rustWs.fixedId;
  const duplicate = await sendCall('message send duplicate id', sendPath(), {
    nodeBody: { id: nodeWs.fixedId, content: 'Again' },
    rustBody: { id: rustWs.fixedId, content: 'Again' },
  });
  assert.equal(duplicate.rust.body.error, 'Message already sent.');
  const shortId = await sendCall('message send ignored short id', sendPath(), {
    who: 'member',
    body: { id: 'short', content: 'Short id ignored' },
  });
  markMessage('ShortId', shortId);
  const adminResult = await sendCall('message send admin exempt from automod', sendPath(), {
    who: 'admin',
    body: { content: 'forbidden' },
  });
  markMessage('Admin', adminResult);
  const blocked = await sendCall('automod block member', sendPath(), {
    who: 'member',
    body: { content: 'forbidden' },
  });
  assert.equal(blocked.rust.body.error, 'AutoMod blocked this message: Bad word.');
  const warnResult = await sendCall('automod alert member passes', sendPath(), {
    who: 'member',
    body: { content: 'warnword' },
  });
  markMessage('Warn', warnResult);
  const timedOut = await sendCall('automod timeout member', sendPath(), {
    who: 'member',
    body: { content: 'timeoutword' },
  });
  assert.equal(timedOut.rust.body.error, 'AutoMod timed you out for 60 minutes: Timeout word.');
  const timeoutState = async (ws) =>
    (
      await client.query(
        'SELECT until, moderator_id FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2',
        [ws.guildId, ws.member.id],
      )
    ).rows[0];
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await timeoutState(ws);
    assert.ok(row, `${side} automod timeout row`);
    assert.equal(row.moderator_id, null, `${side} automod timeout moderator`);
    const remaining = Number(row.until) - Date.now();
    assert.ok(remaining > 59 * 60_000 && remaining <= 60 * 60_000, `${side} timeout length`);
  }
  const timedOutSend = await sendCall('message send while timed out', sendPath(), {
    who: 'member',
    body: { content: 'hello' },
  });
  assert.equal(timedOutSend.rust.body.error, 'You are timed out in this server.');
  const timedOutReact = await call('react while timed out', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '👍' },
  });
  assert.equal(timedOutReact.rust.body.error, 'You are timed out in this server.');
  for (const ws of [nodeWs, rustWs]) {
    await client.query('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [
      ws.guildId,
      ws.member.id,
    ]);
  }
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'INSERT INTO polls (message_id, question, options, expires_at, created_at) VALUES ($1, $2, $3::jsonb, NULL, $4)',
      [ws.msgOwner2, 'Lunch?', JSON.stringify(['Yes', 'No']), Date.now()],
    );
    await client.query(
      'INSERT INTO poll_votes (message_id, user_id, option_index, created_at) VALUES ($1, $2, 0, $3)',
      [ws.msgOwner2, ws.admin.id, Date.now()],
    );
  }
  const listLatest = await call('messages list latest two', 'GET', channelPath('generalId', '/messages?limit=2'));
  for (const [side, body] of [
    ['Node', listLatest.node.body],
    ['Rust', listLatest.rust.body],
  ]) {
    assert.equal(body.messages.length, 2, `${side} latest two length`);
    assert.equal(body.hasMore, true, `${side} latest two hasMore`);
  }
  const listBefore = await call(
    'messages list before cursor',
    'GET',
    (ws) => `/api/channels/${ws.generalId}/messages?limit=2&before=${ws.cursor}`,
  );
  for (const [side, body] of [
    ['Node', listBefore.node.body],
    ['Rust', listBefore.rust.body],
  ]) {
    assert.equal(body.messages.length, 2, `${side} before cursor length`);
    assert.equal(body.hasMore, true, `${side} before cursor hasMore`);
    const polled = body.messages.find((entry) => entry.poll);
    assert.ok(polled, `${side} before cursor poll present`);
    assert.deepEqual(polled.poll, {
      question: 'Lunch?',
      options: [
        { text: 'Yes', votes: 1 },
        { text: 'No', votes: 0 },
      ],
      totalVotes: 1,
      myVote: null,
      expiresAt: null,
      closed: false,
    }, `${side} poll shape`);
  }
  const listAll = await call('messages list all', 'GET', channelPath('generalId', '/messages?limit=100'));
  for (const [side, body] of [
    ['Node', listAll.node.body],
    ['Rust', listAll.rust.body],
  ]) {
    assert.equal(body.hasMore, false, `${side} list all hasMore`);
    assert.equal(body.messages.length, 12, `${side} list all length`);
  }
  await call('messages list bad limit', 'GET', channelPath('generalId', '/messages?limit=abc'));
  await call('messages list zero limit', 'GET', channelPath('generalId', '/messages?limit=0'));
  const listOne = await call('messages list negative limit', 'GET', channelPath('generalId', '/messages?limit=-5'));
  for (const [side, body] of [
    ['Node', listOne.node.body],
    ['Rust', listOne.rust.body],
  ]) {
    assert.equal(body.messages.length, 1, `${side} negative limit max 1`);
    assert.equal(body.hasMore, true, `${side} negative limit hasMore`);
  }
  await call('messages list huge limit', 'GET', channelPath('generalId', '/messages?limit=1000'));
  await call('messages list bad before', 'GET', channelPath('generalId', '/messages?before=abc&limit=100'));
  await call(
    'messages list duplicate limit',
    'GET',
    channelPath('generalId', '/messages?limit=2&limit=5'),
  );
  const listBracket = await call(
    'messages list bracket limit',
    'GET',
    channelPath('generalId', '/messages?limit[]=2'),
  );
  for (const [side, body] of [
    ['Node', listBracket.node.body],
    ['Rust', listBracket.rust.body],
  ]) {
    assert.equal(body.messages.length, 2, `${side} bracket limit length`);
    assert.equal(body.hasMore, true, `${side} bracket limit hasMore`);
  }
  const listAdmin = await call('messages list admin vote view', 'GET', channelPath('generalId', '/messages?limit=100'), {
    who: 'admin',
  });
  for (const [side, body] of [
    ['Node', listAdmin.node.body],
    ['Rust', listAdmin.rust.body],
  ]) {
    const polled = body.messages.find((entry) => entry.poll);
    assert.equal(polled.poll.myVote, 0, `${side} admin poll vote`);
  }
  const repliesOwner = await call('replies owner thread', 'GET', messagePath('msgOwner', '/replies'), {
    who: 'member',
  });
  for (const [side, body] of [
    ['Node', repliesOwner.node.body],
    ['Rust', repliesOwner.rust.body],
  ]) {
    assert.equal(body.parent.id !== undefined, true, `${side} replies parent`);
    assert.equal(body.parent.replyCount, 1, `${side} replies parent count`);
    assert.equal(body.replies.length, 1, `${side} replies length`);
    assert.equal(body.replies[0].content, 'A reply', `${side} replies content`);
  }
  const repliesSticker = await call('replies sticker thread', 'GET', messagePath('msgSticker', '/replies'));
  for (const [side, body] of [
    ['Node', repliesSticker.node.body],
    ['Rust', repliesSticker.rust.body],
  ]) {
    assert.equal(body.parent.stickerId !== null, true, `${side} sticker parent`);
    assert.equal(body.replies.length, 1, `${side} sticker replies length`);
    assert.equal(body.replies[0].replyTo.content, 'Sticker', `${side} sticker replies quote`);
  }
  const repliesUnknown = await call('replies unknown', 'GET', `/api/messages/${crypto.randomUUID()}/replies`);
  assert.equal(repliesUnknown.rust.body.error, 'Message not found.');
  const repliesOutsider = await call('replies outsider', 'GET', messagePath('msgOwner', '/replies'), {
    who: 'outsider',
  });
  assert.equal(repliesOutsider.rust.body.error, 'Message not found.');

  const pollEdit = await call('message edit poll rejected', 'PATCH', messagePath('msgOwner2'), {
    body: { content: 'New text' },
  });
  assert.equal(pollEdit.rust.body.error, 'Polls cannot be edited.');
  await call('message edit signed out', 'PATCH', messagePath('msgImage'), {
    signedOut: true,
    body: { content: 'Nope' },
  });
  const editUnknown = await call('message edit unknown', 'PATCH', `/api/messages/${crypto.randomUUID()}`, {
    body: { content: 'Nope' },
  });
  assert.equal(editUnknown.rust.body.error, 'Message not found.');
  const editOther = await call('message edit other author', 'PATCH', messagePath('msgOwner'), {
    who: 'member',
    body: { content: 'Nope' },
  });
  assert.equal(editOther.rust.body.error, 'You can only edit your own messages.');
  const editEmpty = await call('message edit empty', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: '   ' },
  });
  assert.equal(editEmpty.rust.body.error, 'Message is empty.');
  const editLong = await call('message edit too long', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: 'a'.repeat(4001) },
  });
  assert.equal(editLong.rust.body.error, 'Message is too long.');
  const editEveryone = await call('message edit everyone denied', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: '@everyone' },
  });
  assert.equal(editEveryone.rust.body.error, 'You cannot ping everyone in this server.');
  const editLocked = await call('message edit locked forum reply', 'PATCH', messagePath('forumLockedReply'), {
    body: { content: 'Nope' },
  });
  assert.equal(editLocked.rust.body.error, 'This forum post is locked.');
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (guild_id, user_id) DO UPDATE SET until = EXCLUDED.until',
      [ws.guildId, ws.member.id, Date.now() + 120_000, ws.owner.id, Date.now()],
    );
  }
  const editTimedOut = await call('message edit while timed out', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: 'Nope' },
  });
  assert.equal(editTimedOut.rust.body.error, 'You are timed out in this server.');
  for (const ws of [nodeWs, rustWs]) {
    await client.query('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [
      ws.guildId,
      ws.member.id,
    ]);
    await client.query(
      'DELETE FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2',
      [ws.guildId, ws.member.id],
    );
  }
  const editScreening = await call('message edit screening required', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: 'Nope' },
  });
  assert.equal(editScreening.rust.body.error, 'Accept the server rules before editing messages.');
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      'INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [ws.guildId, ws.member.id, Date.now()],
    );
  }
  const editBlocked = await call('message edit automod blocked', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: 'forbidden' },
  });
  assert.equal(editBlocked.rust.body.error, 'AutoMod blocked this message: Bad word.');
  const editOk = await call('message edit success', 'PATCH', messagePath('msgImage'), {
    who: 'member',
    body: { content: '  Edited   words  ' },
  });
  for (const [side, body] of [
    ['Node', editOk.node.body],
    ['Rust', editOk.rust.body],
  ]) {
    assert.equal(body.message.content, 'Edited   words', `${side} edited content`);
    assert.equal(body.message.editedAt !== null, true, `${side} editedAt set`);
    assert.equal(body.message.attachments.length, 1, `${side} edited keeps media`);
    assert.equal(body.message.mediaType, 'image', `${side} edited media type`);
  }

  await call('react signed out', 'POST', messagePath('msgOwner', '/reactions'), {
    signedOut: true,
    body: { emoji: '👍' },
  });
  const reactUnknown = await call('react unknown message', 'POST', `/api/messages/${crypto.randomUUID()}/reactions`, {
    body: { emoji: '👍' },
  });
  assert.equal(reactUnknown.rust.body.error, 'Message not found.');
  const reactOutsider = await call('react outsider', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'outsider',
    body: { emoji: '👍' },
  });
  assert.equal(reactOutsider.rust.body.error, 'Message not found.');
  const reactEmpty = await call('react empty emoji', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '' },
  });
  assert.equal(reactEmpty.rust.body.error, 'Pick an emoji.');
  const reactAdd = await call('react add thumbs up', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '👍' },
  });
  for (const [side, body] of [
    ['Node', reactAdd.node.body],
    ['Rust', reactAdd.rust.body],
  ]) {
    assert.equal(body.role, null, `${side} react role null`);
    assert.equal(body.granted, false, `${side} react not granted`);
    assert.equal(body.message.reactions['👍'].length, 1, `${side} react added`);
  }
  await call('react remove thumbs up', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '👍' },
  });
  const reactLong = await call('react long emoji slice', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '1234567890' },
  });
  for (const [side, body] of [
    ['Node', reactLong.node.body],
    ['Rust', reactLong.rust.body],
  ]) {
    assert.ok(body.message.reactions['12345678'], `${side} emoji sliced to 8`);
  }
  await call('react remove long emoji', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '1234567890' },
  });
  const setRole = await call('reaction role set', 'PUT', messagePath('msgOwner', '/reaction-roles'), {
    nodeBody: { emoji: '🎉', roleId: nodeWs.roleId },
    rustBody: { emoji: '🎉', roleId: rustWs.roleId },
  });
  for (const [side, body] of [
    ['Node', setRole.node.body],
    ['Rust', setRole.rust.body],
  ]) {
    assert.equal(body.ok, true, `${side} reaction role ok`);
    assert.equal(body.role.name, 'Mods', `${side} reaction role name`);
    assert.equal(body.role.color, '#abc123', `${side} reaction role color`);
    assert.equal(body.role.permissions, 5, `${side} reaction role permissions`);
    assert.equal(body.role.position, 110, `${side} reaction role position`);
  }
  const channelRoles = await call(
    'reaction roles channel list',
    'GET',
    channelPath('generalId', '/reaction-roles'),
    { who: 'member' },
  );
  for (const [side, body] of [
    ['Node', channelRoles.node.body],
    ['Rust', channelRoles.rust.body],
  ]) {
    assert.equal(body.roles.length, 1, `${side} channel reaction roles length`);
    assert.equal(body.roles[0].emoji, '🎉', `${side} channel reaction emoji`);
    assert.equal(body.roles[0].roleName, 'Mods', `${side} channel reaction role name`);
  }
  const messageRoles = await call(
    'reaction roles message list',
    'GET',
    messagePath('msgOwner', '/reaction-roles'),
    { who: 'member' },
  );
  for (const [side, body] of [
    ['Node', messageRoles.node.body],
    ['Rust', messageRoles.rust.body],
  ]) {
    assert.equal(body.roles.length, 1, `${side} message reaction roles length`);
    assert.equal(body.roles[0].roleColor, '#abc123', `${side} message reaction role color`);
  }
  const roleMemberSet = await call(
    'reaction role member forbidden',
    'PUT',
    messagePath('msgOwner', '/reaction-roles'),
    { who: 'member', nodeBody: { emoji: '🎉', roleId: nodeWs.roleId }, rustBody: { emoji: '🎉', roleId: rustWs.roleId } },
  );
  assert.equal(roleMemberSet.rust.body.error, 'Only the owner can change roles.');
  const roleUnknown = await call(
    'reaction role unknown role',
    'PUT',
    messagePath('msgOwner', '/reaction-roles'),
    { nodeBody: { emoji: '🎉', roleId: crypto.randomUUID() }, rustBody: { emoji: '🎉', roleId: crypto.randomUUID() } },
  );
  assert.equal(roleUnknown.rust.body.error, 'That role is not in this server.');
  const roleEmptyEmoji = await call(
    'reaction role empty emoji',
    'PUT',
    messagePath('msgOwner', '/reaction-roles'),
    { nodeBody: { emoji: ' ', roleId: nodeWs.roleId }, rustBody: { emoji: ' ', roleId: rustWs.roleId } },
  );
  assert.equal(roleEmptyEmoji.rust.body.error, 'Pick an emoji.');
  const reactRoleOn = await call('react grants reaction role', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '🎉' },
  });
  for (const [side, body] of [
    ['Node', reactRoleOn.node.body],
    ['Rust', reactRoleOn.rust.body],
  ]) {
    assert.equal(body.granted, true, `${side} reaction role granted`);
    assert.equal(body.role.name, 'Mods', `${side} reaction role role`);
    assert.equal(body.message.reactions['🎉'].length, 2, `${side} reaction role reaction shown`);
  }
  const memberRoleRows = async (ws) =>
    Number(
      (
        await client.query(
          'SELECT COUNT(*)::int AS n FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3',
          [ws.guildId, ws.member.id, ws.roleId],
        )
      ).rows[0].n,
    );
  assert.equal(await memberRoleRows(nodeWs), 1);
  assert.equal(await memberRoleRows(rustWs), 1);
  const reactRoleOff = await call('react removes reaction role', 'POST', messagePath('msgOwner', '/reactions'), {
    who: 'member',
    body: { emoji: '🎉' },
  });
  for (const [side, body] of [
    ['Node', reactRoleOff.node.body],
    ['Rust', reactRoleOff.rust.body],
  ]) {
    assert.equal(body.granted, false, `${side} reaction role not granted`);
    assert.equal(body.role.name, 'Mods', `${side} reaction role role returned`);
  }
  assert.equal(await memberRoleRows(nodeWs), 0);
  assert.equal(await memberRoleRows(rustWs), 0);
  await call(
    'reaction role delete',
    'DELETE',
    messagePath('msgOwner', `/reaction-roles/${encodeURIComponent('🎉')}`),
  );
  const rolesAfterDelete = await call(
    'reaction roles message list empty',
    'GET',
    messagePath('msgOwner', '/reaction-roles'),
  );
  assert.deepEqual(rolesAfterDelete.rust.body, { roles: [] });

  await call('pin signed out', 'PUT', messagePath('msgOwner', '/pin'), { signedOut: true });
  const pinUnknown = await call('pin unknown message', 'PUT', `/api/messages/${crypto.randomUUID()}/pin`);
  assert.equal(pinUnknown.rust.body.error, 'Message not found.');
  const pinMember = await call('pin member forbidden', 'PUT', messagePath('msgOwner', '/pin'), {
    who: 'member',
  });
  assert.equal(pinMember.rust.body.error, 'You cannot pin messages here.');
  const pinForum = await call('pin forum message', 'PUT', messagePath('msgForumReply', '/pin'));
  assert.equal(pinForum.rust.body.error, 'Message not found.');
  const pinReply = await call('pin thread reply', 'PUT', messagePath('msgReply', '/pin'));
  assert.equal(pinReply.rust.body.error, 'Pin a message in the channel, not a thread reply.');
  await pause();
  const pinFirst = await call('pin owner message', 'PUT', messagePath('msgOwner', '/pin'));
  for (const [side, body] of [
    ['Node', pinFirst.node.body],
    ['Rust', pinFirst.rust.body],
  ]) {
    assert.equal(body.message.pinned, true, `${side} pinned flag`);
    assert.equal(body.message.replyCount, 1, `${side} pinned reply count`);
  }
  await call('pin owner message again', 'PUT', messagePath('msgOwner', '/pin'));
  const pinsOwner = await call('pins list owner', 'GET', channelPath('generalId', '/pins'));
  for (const [side, body] of [
    ['Node', pinsOwner.node.body],
    ['Rust', pinsOwner.rust.body],
  ]) {
    assert.equal(body.pins.length, 1, `${side} pins count`);
    assert.equal(body.pins[0].authorName, 'User o', `${side} pin author name`);
    assert.equal(body.pins[0].authorColor, '#334455', `${side} pin author color`);
    assert.equal(body.pins[0].authorAvatarUrl, null, `${side} pin author avatar`);
    assert.equal(body.pins[0].content, 'Hello general', `${side} pin content`);
    assert.equal(body.pins[0].mediaUrl, null, `${side} pin mediaUrl`);
    assert.equal(body.pins[0].mediaType, null, `${side} pin mediaType`);
    assert.equal(body.pins[0].mediaName, null, `${side} pin mediaName`);
    assert.equal(body.pins[0].mediaSize, null, `${side} pin mediaSize`);
    assert.deepEqual(body.pins[0].attachments, [], `${side} pin attachments`);
  }
  await call('pins list member', 'GET', channelPath('generalId', '/pins'), { who: 'member' });
  const pinsVoice = await call('pins list voice', 'GET', channelPath('voiceId', '/pins'));
  assert.equal(pinsVoice.rust.body.error, 'Channel not found.');
  await pause();
  const pinImage = await call('pin image message', 'PUT', messagePath('msgImage', '/pin'));
  for (const [side, body] of [
    ['Node', pinImage.node.body],
    ['Rust', pinImage.rust.body],
  ]) {
    assert.equal(body.message.pinned, true, `${side} image pinned`);
    assert.equal(body.message.mediaType, 'image', `${side} pinned image type`);
  }
  const pinsTwo = await call('pins list two', 'GET', channelPath('generalId', '/pins'));
  for (const [side, body] of [
    ['Node', pinsTwo.node.body],
    ['Rust', pinsTwo.rust.body],
  ]) {
    assert.equal(body.pins.length, 2, `${side} pins two count`);
    assert.equal(body.pins[0].mediaType, 'image', `${side} pins two first media`);
    assert.equal(body.pins[0].mediaName, null, `${side} pins two first name`);
    assert.equal(body.pins[0].mediaSize, 10, `${side} pins two first size`);
    assert.equal(body.pins[0].attachments.length, 1, `${side} pins two first attachments`);
    assert.equal(body.pins[0].attachments[0].type, 'image', `${side} pins two attachment type`);
    assert.equal(body.pins[1].content, 'Hello general', `${side} pins two second`);
  }
  await call('unpin image message', 'DELETE', messagePath('msgImage', '/pin'));
  await call('unpin owner message', 'DELETE', messagePath('msgOwner', '/pin'));
  const pinsEmpty = await call('pins list empty', 'GET', channelPath('generalId', '/pins'));
  assert.deepEqual(pinsEmpty.rust.body, { pins: [] });
  const unpinMember = await call('unpin member forbidden', 'DELETE', messagePath('msgOwner', '/pin'), {
    who: 'member',
  });
  assert.equal(unpinMember.rust.body.error, 'You cannot pin messages here.');
  await call('unpin forum message', 'DELETE', messagePath('msgForumReply', '/pin'));
  const unpinUnknown = await call('unpin unknown message', 'DELETE', `/api/messages/${crypto.randomUUID()}/pin`);
  assert.equal(unpinUnknown.rust.body.error, 'Message not found.');
  await call('message delete signed out', 'DELETE', messagePath('msgAdmin'), { signedOut: true });
  const deleteUnknown = await call('message delete unknown', 'DELETE', `/api/messages/${crypto.randomUUID()}`);
  assert.equal(deleteUnknown.rust.body.error, 'Message not found.');
  const deleteOther = await call('message delete member cannot', 'DELETE', messagePath('msgOwner'), {
    who: 'member',
  });
  assert.equal(deleteOther.rust.body.error, 'You cannot delete this message.');
  const deleteOwnerMsg = await call('message delete admin cannot owner', 'DELETE', messagePath('msgOwner'), {
    who: 'admin',
  });
  assert.equal(deleteOwnerMsg.rust.body.error, 'The owner’s messages cannot be deleted.');
  await call('message delete owner deletes admin', 'DELETE', messagePath('msgAdmin'));
  await call('message delete admin deletes member', 'DELETE', messagePath('msgMulti'), {
    who: 'admin',
  });
  await call('message delete member deletes own', 'DELETE', messagePath('msgWarn'), {
    who: 'member',
  });
  const deleteAgain = await call('message delete already gone', 'DELETE', messagePath('msgAdmin'));
  assert.equal(deleteAgain.rust.body.error, 'Message not found.');
  for (const ws of [nodeWs, rustWs]) {
    const row = await client.query('SELECT 1 FROM messages WHERE id = $1', [ws.msgAdmin]);
    assert.equal(row.rowCount, 0, 'deleted message row gone');
  }
  const listAfterDelete = await call('messages list after delete', 'GET', channelPath('generalId', '/messages?limit=100'));
  for (const [side, body] of [
    ['Node', listAfterDelete.node.body],
    ['Rust', listAfterDelete.rust.body],
  ]) {
    assert.equal(body.messages.length, 9, `${side} messages after delete`);
    assert.ok(!body.messages.some((entry) => entry.content === 'forbidden'), `${side} deleted admin gone`);
  }

  for (const ws of [nodeWs, rustWs]) {
    const base = Date.now();
    for (let index = 0; index < 50; index += 1) {
      const id = crypto.randomUUID();
      await client.query(
        'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
        [id, ws.generalId, ws.owner.id, `Dummy pin ${index}`, base + index],
      );
      await client.query(
        'INSERT INTO message_pins (message_id, channel_id, pinned_by, pinned_at) VALUES ($1, $2, $3, $4)',
        [id, ws.generalId, ws.owner.id, base + index],
      );
    }
  }
  const pinLimit = await call('pin channel limit', 'PUT', messagePath('msgOwner', '/pin'));
  assert.equal(pinLimit.rust.body.error, 'A channel can hold 50 pins. Remove one first.');
  const pinsFull = await call('pins list full', 'GET', channelPath('generalId', '/pins'));
  for (const [side, body] of [
    ['Node', pinsFull.node.body],
    ['Rust', pinsFull.rust.body],
  ]) {
    assert.equal(body.pins.length, 50, `${side} full pins count`);
    assert.equal(body.pins[0].content, 'Dummy pin 49', `${side} full pins first`);
    assert.equal(body.pins[49].content, 'Dummy pin 0', `${side} full pins last`);
  }

  const auditRows = async (ws) =>
    (
      await client.query(
        'SELECT action, actor_id, target_name, note FROM guild_audit WHERE guild_id = $1 ORDER BY action, COALESCE(target_name, \'\'), COALESCE(note, \'\')',
        [ws.guildId],
      )
    ).rows.map((row) => [row.action, row.actor_id, row.target_name, row.note]);
  const nodeAudit = await auditRows(nodeWs);
  const rustAudit = await auditRows(rustWs);
  assert.deepEqual(nodeAudit, rustAudit, 'message automod audit rows');
  assert.deepEqual(
    rustAudit.map((row) => row[0]),
    ['automod_alert', 'automod_block', 'automod_block', 'automod_timeout'],
    'message automod actions',
  );
  assert.ok(rustAudit.every((row) => row[1] === null), 'automod actor is null');
  assert.ok(
    rustAudit.every((row) => row[2] === 'User m'),
    'automod target name',
  );
  assert.ok(
    rustAudit.some((row) => row[3] === 'Rule “Timeout word” matched · 60 minutes'),
    'automod timeout note',
  );

  const emojiUses = async (ws) =>
    Number(
      (
        await client.query('SELECT uses FROM guild_emojis WHERE id = $1', [ws.emojiId])
      ).rows[0].uses,
    );
  const stickerUses = async (ws) =>
    Number(
      (
        await client.query('SELECT uses FROM guild_stickers WHERE id = $1', [ws.stickerId])
      ).rows[0].uses,
    );
  assert.equal(await emojiUses(nodeWs), 1);
  assert.equal(await emojiUses(rustWs), 1);
  assert.equal(await stickerUses(nodeWs), 1);
  assert.equal(await stickerUses(rustWs), 1);
  const mentionRows = async (ws) =>
    (
      await client.query(
        'SELECT user_id, message_id, author_id FROM mentions WHERE guild_id = $1 ORDER BY user_id, message_id',
        [ws.guildId],
      )
    ).rows.map((row) => [
      flowLabel(ws, row.user_id),
      flowLabel(ws, row.message_id),
      flowLabel(ws, row.author_id),
    ]);
  assert.deepEqual(await mentionRows(nodeWs), await mentionRows(rustWs), 'mention rows');
  assert.deepEqual(await mentionRows(rustWs), [['<owner>', '<msg-Mention>', '<member>']]);
  const replyAlertRows = async (ws) =>
    (
      await client.query(
        'SELECT user_id, message_id, parent_id, author_id FROM reply_alerts WHERE guild_id = $1 ORDER BY user_id, message_id',
        [ws.guildId],
      )
    ).rows.map((row) => [
      flowLabel(ws, row.user_id),
      flowLabel(ws, row.message_id),
      flowLabel(ws, row.parent_id),
      flowLabel(ws, row.author_id),
    ]);
  assert.deepEqual(await replyAlertRows(nodeWs), await replyAlertRows(rustWs), 'reply alert rows');
  assert.deepEqual(await replyAlertRows(rustWs), [
    ['<owner>', '<msg-Reply>', '<msg-Owner>', '<member>'],
  ]);
  const pinCount = async (ws) =>
    Number(
      (
        await client.query('SELECT COUNT(*)::int AS n FROM message_pins WHERE channel_id = $1', [
          ws.generalId,
        ])
      ).rows[0].n,
    );
  assert.equal(await pinCount(nodeWs), 50);
  assert.equal(await pinCount(rustWs), 50);
  const memberRolesLeft = async (ws) =>
    Number(
      (
        await client.query(
          'SELECT COUNT(*)::int AS n FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2',
          [ws.guildId, ws.member.id],
        )
      ).rows[0].n,
    );
  assert.equal(await memberRolesLeft(nodeWs), 0);
  assert.equal(await memberRolesLeft(rustWs), 0);
  console.log('ok  message routes: Node and Rust match');
}

async function compareGuildFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'n');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'r');
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false } = options;
    const nodePath = typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn;
    const rustPath = typeof pathFn === 'function' ? pathFn(rustWs) : pathFn;
    return compareSides(label, method, nodePath, rustPath, {
      nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
      rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
      body,
      nodeBody,
      rustBody,
      normalize: (value, side) => (side === 'node' ? nodeWs : rustWs).normalize(value),
    });
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id is not a UUID`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id is not a UUID`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
  };
  const rolesPath = (ws) => `/api/guilds/${ws.guildId}/roles`;
  const newGuildCall = (label, method, suffix, options = {}) =>
    call(
      label,
      method,
      (ws) => `/api/guilds/${ws.newGuildId}${suffix}`,
      options,
    );

  await call('roles signed out', 'GET', rolesPath, { signedOut: true });
  await call('roles owner list', 'GET', rolesPath);
  await call('roles member list', 'GET', rolesPath, { who: 'member' });
  await call('roles outsider list', 'GET', rolesPath, { who: 'outsider' });

  await call('guild create signed out', 'POST', '/api/guilds', {
    signedOut: true,
    body: { name: 'Test Server' },
  });
  await call('guild create short name', 'POST', '/api/guilds', { body: { name: 'a' } });
  await call('guild create non-string name', 'POST', '/api/guilds', { body: { name: 5 } });
  await call('guild create reserved name', 'POST', '/api/guilds', { body: { name: 'cove' } });
  const created = await call('guild create', 'POST', '/api/guilds', {
    body: { name: '  New   Server ', iconColor: '#AABBCC' },
  });
  const newNodeGuildId = created.node.body.guild.id;
  const rustNewGuildId = created.rust.body.guild.id;
  markIds('<new-guild>', newNodeGuildId, rustNewGuildId);
  nodeWs.newGuildId = newNodeGuildId;
  rustWs.newGuildId = rustNewGuildId;
  for (const [side, body] of [
    ['Node', created.node.body.guild],
    ['Rust', created.rust.body.guild],
  ]) {
    assert.equal(body.name, 'New Server', `${side} new guild name`);
    assert.equal(body.iconColor, '#AABBCC', `${side} new guild color`);
    assert.equal(body.role, 'owner', `${side} new guild role`);
    assert.match(body.inviteCode, /^[0-9a-f]{16}$/, `${side} invite code`);
    assert.deepEqual(
      body.channels.map((entry) => entry.name),
      ['welcome', 'general', 'Lounge'],
      `${side} default channels`,
    );
    assert.equal(body.members[0].permissions.length, 13, `${side} owner permissions`);
  }
  const defaultColor = await call('guild create default color', 'POST', '/api/guilds', {
    body: { name: 'Alpha' },
  });
  for (const [side, body] of [
    ['Node', defaultColor.node.body.guild],
    ['Rust', defaultColor.rust.body.guild],
  ]) {
    assert.equal(body.iconColor, '#ffb27d', `${side} default icon colour`);
  }

  for (const [ws, guildId] of [
    [nodeWs, nodeWs.newGuildId],
    [rustWs, rustWs.newGuildId],
  ]) {
    for (const [index, [who, role]] of [
      ['member', 'member'],
      ['admin', 'admin'],
      ['bot', 'member'],
    ].entries()) {
      await client.query(
        `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)`,
        [guildId, ws[who].id, role, Date.now() + 10 + index],
      );
    }
  }

  await newGuildCall('guild patch outsider', 'PATCH', '', {
    who: 'outsider',
    body: { name: 'Nope' },
  });
  await newGuildCall('guild patch member', 'PATCH', '', {
    who: 'member',
    body: { name: 'Nope' },
  });
  await newGuildCall('guild patch admin rename', 'PATCH', '', {
    who: 'admin',
    body: { name: 'Admin Rename' },
  });
  await newGuildCall('guild patch non-string name', 'PATCH', '', {
    who: 'owner',
    body: { name: 5 },
  });
  await newGuildCall('guild patch rule and name', 'PATCH', '', {
    who: 'owner',
    body: { requireAdmin2fa: true, iconColor: '#112233', welcomeMessage: '  Hi   there ' },
  });
  await newGuildCall('guild patch admin blocked by two-factor', 'PATCH', '', {
    who: 'admin',
    body: { name: 'Blocked' },
  });
  await newGuildCall('guild admin two-factor get', 'GET', '/admin-2fa', { who: 'admin' });
  await newGuildCall('guild admin two-factor outsider', 'GET', '/admin-2fa', {
    who: 'outsider',
  });
  await newGuildCall('guild admin two-factor set by admin', 'PATCH', '/admin-2fa', {
    who: 'admin',
    body: { require: false },
  });
  await newGuildCall('guild admin two-factor set by owner', 'PATCH', '/admin-2fa', {
    who: 'owner',
    body: { require: false },
  });
  await newGuildCall('guild patch bad icon id', 'PATCH', '', {
    who: 'owner',
    body: { iconMediaId: 'not-a-uuid' },
  });
  await newGuildCall('guild patch unknown icon', 'PATCH', '', {
    who: 'owner',
    body: { iconMediaId: crypto.randomUUID() },
  });
  await newGuildCall('guild patch wrong icon kind', 'PATCH', '', {
    who: 'owner',
    nodeBody: { iconMediaId: nodeWs.wrongBannerMediaId },
    rustBody: { iconMediaId: rustWs.wrongBannerMediaId },
  });
  await newGuildCall('guild patch icon and banner', 'PATCH', '', {
    who: 'owner',
    nodeBody: {
      iconMediaId: nodeWs.iconMediaId,
      bannerMediaId: nodeWs.bannerMediaId,
      welcomeChannelId: nodeWs.welcomeId,
    },
    rustBody: {
      iconMediaId: rustWs.iconMediaId,
      bannerMediaId: rustWs.bannerMediaId,
      welcomeChannelId: rustWs.welcomeId,
    },
  });
  await newGuildCall('guild patch wrong banner kind', 'PATCH', '', {
    who: 'owner',
    nodeBody: { bannerMediaId: nodeWs.otherIconMediaId },
    rustBody: { bannerMediaId: rustWs.otherIconMediaId },
  });
  await newGuildCall('guild patch bad welcome channel', 'PATCH', '', {
    who: 'owner',
    body: { welcomeChannelId: crypto.randomUUID() },
  });
  await newGuildCall('guild patch non-uuid welcome', 'PATCH', '', {
    who: 'owner',
    body: { welcomeChannelId: 5 },
  });
  await newGuildCall('guild patch clear images', 'PATCH', '', {
    who: 'owner',
    body: { iconMediaId: null, bannerMediaId: '', welcomeChannelId: null, welcomeMessage: 5 },
  });
  await newGuildCall('guild patch array body', 'PATCH', '', {
    who: 'owner',
    body: [1, 2],
  });

  const leaveCreated = await call('guild create for leave', 'POST', '/api/guilds', {
    body: { name: 'Leave Server' },
  });
  const nodeLeaveGuildId = leaveCreated.node.body.guild.id;
  const rustLeaveGuildId = leaveCreated.rust.body.guild.id;
  markIds('<leave-guild>', nodeLeaveGuildId, rustLeaveGuildId);
  nodeWs.leaveGuildId = nodeLeaveGuildId;
  rustWs.leaveGuildId = rustLeaveGuildId;
  for (const ws of [nodeWs, rustWs]) {
    await client.query(
      `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
       VALUES ($1, $2, 'member', $3), ($1, $4, 'member', $5)`,
      [ws.leaveGuildId, ws.member.id, Date.now(), ws.bot.id, Date.now() + 1],
    );
  }
  const leavePath = (ws) => `/api/guilds/${ws.leaveGuildId}/leave`;
  await call('guild leave outsider', 'POST', leavePath, {
    who: 'outsider',
    body: {},
  });
  await call('guild leave owner', 'POST', leavePath, { body: {} });
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await client.query(
      `SELECT g.owner_id, m.role FROM guilds g
         JOIN guild_members m ON m.guild_id = g.id AND m.user_id = $2
        WHERE g.id = $1`,
      [ws.leaveGuildId, ws.member.id],
    );
    assert.equal(row.rowCount, 1, `${side} leave owner transfer`);
    assert.equal(row.rows[0].owner_id, ws.member.id, `${side} leave new owner`);
    assert.equal(row.rows[0].role, 'owner', `${side} leave new role`);
    const old = await client.query(
      'SELECT user_id FROM guild_members WHERE guild_id = $1 AND user_id = $2',
      [ws.leaveGuildId, ws.owner.id],
    );
    assert.equal(old.rowCount, 0, `${side} leave old membership`);
  }
  await call('guild leave last person', 'POST', leavePath, { who: 'member', body: {} });
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const gone = await client.query('SELECT id FROM guilds WHERE id = $1', [ws.leaveGuildId]);
    assert.equal(gone.rowCount, 0, `${side} leave deletes last guild`);
  }

  // Guild plan cap: the free plan allows 5 owned servers.
  await call('guild create plan cap one', 'POST', '/api/guilds', {
    body: { name: 'Cap One' },
  });
  await call('guild create plan cap two', 'POST', '/api/guilds', {
    body: { name: 'Cap Two' },
  });
  await call('guild create plan cap hit', 'POST', '/api/guilds', {
    body: { name: 'Cap Three' },
  });

  // Roles on the seeded guild.
  await call('role create signed out', 'POST', rolesPath, {
    signedOut: true,
    body: { name: 'Mods' },
  });
  await call('role create member forbidden', 'POST', rolesPath, {
    who: 'member',
    body: { name: 'Mods' },
  });
  await call('role create blank name', 'POST', rolesPath, { body: { name: '   ' } });
  await call('role create non-array permissions', 'POST', rolesPath, {
    body: { name: 'Mods', permissions: 'sendMessages' },
  });
  await call('role create non-custom permission', 'POST', rolesPath, {
    body: { name: 'Mods', permissions: ['manageGuild'] },
  });
  await call('role create non-string permission', 'POST', rolesPath, {
    body: { name: 'Mods', permissions: [5] },
  });
  await call('role create null permission', 'POST', rolesPath, {
    body: { name: 'Mods', permissions: [null] },
  });
  const roleOne = await call('role create first', 'POST', rolesPath, {
    body: {
      name: ' Mods Two ',
      color: '#ABCDEF',
      permissions: ['sendMessages', 'manageMessages', 'sendMessages'],
      hoist: true,
    },
  });
  const nodeRoleNewId = roleOne.node.body.role.id;
  const rustRoleNewId = roleOne.rust.body.role.id;
  markIds('<role-new>', nodeRoleNewId, rustRoleNewId);
  for (const [side, body] of [
    ['Node', roleOne.node.body.role],
    ['Rust', roleOne.rust.body.role],
  ]) {
    assert.equal(body.name, 'Mods Two', `${side} new role name`);
    assert.equal(body.color, '#abcdef', `${side} new role color`);
    assert.deepEqual(
      body.permissions,
      ['sendMessages', 'manageMessages'],
      `${side} new role permissions`,
    );
    assert.equal(body.position, 120, `${side} new role position`);
    assert.equal(body.hoist, true, `${side} new role hoist`);
    assert.equal(body.memberCount, 0, `${side} new role count`);
  }
  const roleTwo = await call('role create second', 'POST', rolesPath, {
    body: { name: 'Helpers', color: 'blue', hoist: 'yes' },
  });
  const nodeRoleHelperId = roleTwo.node.body.role.id;
  const rustRoleHelperId = roleTwo.rust.body.role.id;
  markIds('<role-helper>', nodeRoleHelperId, rustRoleHelperId);
  for (const [side, body] of [
    ['Node', roleTwo.node.body.role],
    ['Rust', roleTwo.rust.body.role],
  ]) {
    assert.equal(body.color, '#9aa4b2', `${side} fallback role color`);
    assert.equal(body.position, 130, `${side} second role position`);
    assert.equal(body.hoist, false, `${side} strict hoist`);
  }
  const rolePatchPath = (idKey) => (ws) => `/api/guilds/${ws.guildId}/roles/${ws[idKey]}`;
  nodeWs.roleNewId = nodeRoleNewId;
  rustWs.roleNewId = rustRoleNewId;
  nodeWs.roleHelperId = nodeRoleHelperId;
  rustWs.roleHelperId = rustRoleHelperId;
  await call('role patch unknown', 'PATCH', (ws) => `/api/guilds/${ws.guildId}/roles/${crypto.randomUUID()}`, {
    body: { name: 'Nope' },
  });
  await call('role patch null name', 'PATCH', rolePatchPath('roleNewId'), {
    body: { name: null },
  });
  await call('role patch fields', 'PATCH', rolePatchPath('roleNewId'), {
    body: { name: ' Crew ', color: 'bad', permissions: ['addReactions'] },
  });
  await call('role patch keeps permissions', 'PATCH', rolePatchPath('roleNewId'), {
    body: { hoist: false },
  });
  await call('role patch color only', 'PATCH', rolePatchPath('roleHelperId'), {
    body: { color: '#00FF00' },
  });
  await call('role patch non-custom permission', 'PATCH', rolePatchPath('roleHelperId'), {
    body: { permissions: ['viewChannel'] },
  });
  const orderPath = (ws) => `/api/guilds/${ws.guildId}/roles/order`;
  await call('role order member forbidden', 'PUT', orderPath, {
    who: 'member',
    body: { ids: [] },
  });
  await call('role order non-array', 'PUT', orderPath, { body: { ids: 'nope' } });
  await call('role order partial', 'PUT', orderPath, {
    nodeBody: { ids: [nodeWs.roleNewId] },
    rustBody: { ids: [rustWs.roleNewId] },
  });
  await call('role order full', 'PUT', orderPath, {
    nodeBody: { ids: [nodeWs.roleNewId, nodeWs.roleId, nodeWs.roleHelperId, nodeWs.roleNewId] },
    rustBody: { ids: [rustWs.roleNewId, rustWs.roleId, rustWs.roleHelperId, rustWs.roleNewId] },
  });
  await call('role list after order', 'GET', rolesPath);
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const rows = await client.query(
      'SELECT id, position FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC',
      [ws.guildId],
    );
    assert.deepEqual(
      rows.rows.map((row) => row.position),
      [30, 20, 10],
      `${side} role order positions`,
    );
  }
  const memberRolesPath = (ws) => `/api/guilds/${ws.guildId}/members/${ws.member.id}/roles`;
  const botRolesPath = (ws) => `/api/guilds/${ws.guildId}/members/${ws.bot.id}/roles`;
  const outsiderRolesPath = (ws) =>
    `/api/guilds/${ws.guildId}/members/${ws.outsider.id}/roles`;
  await call('member roles member forbidden', 'PUT', memberRolesPath, {
    who: 'member',
    body: { roleIds: [] },
  });
  await call('member roles outsider target', 'PUT', outsiderRolesPath, {
    body: { roleIds: [] },
  });
  await call('member roles non-array', 'PUT', memberRolesPath, { body: { roleIds: 'x' } });
  await call('member roles too many', 'PUT', memberRolesPath, {
    body: { roleIds: Array.from({ length: 21 }, () => crypto.randomUUID()) },
  });
  await call('member roles bot target', 'PUT', botRolesPath, {
    nodeBody: { roleIds: [nodeWs.roleId] },
    rustBody: { roleIds: [rustWs.roleId] },
  });
  await call('member roles unknown role', 'PUT', memberRolesPath, {
    body: { roleIds: [crypto.randomUUID()] },
  });
  await call('member roles assign', 'PUT', memberRolesPath, {
    nodeBody: { roleIds: [nodeWs.roleId, nodeWs.roleNewId, nodeWs.roleId] },
    rustBody: { roleIds: [rustWs.roleId, rustWs.roleNewId, rustWs.roleId] },
  });
  await call('role list after assign', 'GET', rolesPath);
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const rows = await client.query(
      'SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 ORDER BY role_id',
      [ws.guildId, ws.member.id],
    );
    const expected = [ws.roleId, ws.roleNewId].map((roleId) => roleId).sort();
    assert.deepEqual(
      rows.rows.map((row) => row.role_id).sort(),
      expected,
      `${side} member role rows`,
    );
  }
  await call('role delete unknown', 'DELETE', (ws) =>
    `/api/guilds/${ws.guildId}/roles/${crypto.randomUUID()}`,
  );
  await call('role delete member forbidden', 'DELETE', rolePatchPath('roleNewId'), {
    who: 'member',
  });
  await call('role delete', 'DELETE', rolePatchPath('roleNewId'));
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const left = await client.query(
      'SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND role_id = $2',
      [ws.guildId, ws.roleNewId],
    );
    assert.equal(left.rowCount, 0, `${side} role delete clears assignments`);
  }
  await call('role list after delete', 'GET', rolesPath);
  assert.deepEqual(
    await guildAuditRows(nodeWs.guildId),
    await guildAuditRows(rustWs.guildId),
    'guild audit rows differ between Node and Rust',
  );

  // Delete the new guild.
  await call('guild delete missing', 'DELETE', `/api/guilds/${crypto.randomUUID()}`);
  await newGuildCall('guild delete member forbidden', 'DELETE', '', { who: 'member' });
  await newGuildCall('guild delete owner', 'DELETE', '');
  for (const [side, guildId] of [
    ['Node', nodeWs.newGuildId],
    ['Rust', rustWs.newGuildId],
  ]) {
    const gone = await client.query('SELECT id FROM guilds WHERE id = $1', [guildId]);
    assert.equal(gone.rowCount, 0, `${side} guild delete`);
  }
  // Made-role cap: a server can hold 20 made roles. Two exist now.
  for (let i = 1; i <= 18; i += 1) {
    for (const [side, ws, port] of [
      ['Node', nodeWs, nodePort],
      ['Rust', rustWs, rustPort],
    ]) {
      const payload = JSON.stringify({ name: `Extra ${i}` });
      const answer = await requestApi(port, `/api/guilds/${ws.guildId}/roles`, {
        method: 'POST',
        headers: {
          cookie: ws.owner.cookie,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
        body: payload,
      });
      assert.equal(answer.status, 201, `${side} extra role ${i} created`);
    }
  }
  await call('role create cap hit', 'POST', rolesPath, {
    body: { name: 'Over Cap' },
  });
  console.log('ok  guild and role routes: Node and Rust match');
}

async function compareAssetAutoModFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'asn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'asr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false } = options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: (value, side) => messageNormalizeValue(wsFor(side), value),
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
  };
  const automodPath = (ws) => `/api/guilds/${ws.guildId}/automod`;
  const rulePath = (key) => (ws) => `/api/guilds/${ws.guildId}/automod/${ws[key]}`;
  const emojiPath = (ws) => `/api/guilds/${ws.guildId}/emojis`;
  const emojiItemPath = (key) => (ws) => `/api/guilds/${ws.guildId}/emojis/${ws[key]}`;
  const stickerPath = (ws) => `/api/guilds/${ws.guildId}/stickers`;
  const stickerItemPath = (key) => (ws) => `/api/guilds/${ws.guildId}/stickers/${ws[key]}`;
  const soundPath = (ws) => `/api/guilds/${ws.guildId}/sounds`;
  const soundItemPath = (key) => (ws) => `/api/guilds/${ws.guildId}/sounds/${ws[key]}`;
  const addMedia = async (ws, owner, kind, mime, size, label) => {
    const id = crypto.randomUUID();
    await client.query(
      'INSERT INTO media (id, owner_id, kind, mime, size, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, owner.id, kind, mime, size, Date.now()],
    );
    ws.known[`/api/media/${id}`] = label;
    return id;
  };
  const mediaCount = async (id) => {
    const result = await client.query('SELECT count(*)::int AS n FROM media WHERE id = $1', [id]);
    return result.rows[0].n;
  };
  for (const ws of [nodeWs, rustWs]) {
    ws.emojiNewMedia = await addMedia(ws, ws.owner, 'emoji', 'image/png', 20, '<url-emoji-new>');
    ws.emojiWrongKind = await addMedia(ws, ws.owner, 'message', 'image/png', 20, '<url-emoji-kind>');
    ws.emojiAudio = await addMedia(ws, ws.owner, 'emoji', 'audio/mpeg', 20, '<url-emoji-audio>');
    ws.memberEmojiMedia = await addMedia(ws, ws.member, 'emoji', 'image/png', 20, '<url-emoji-member>');
    ws.stickerNewMedia = await addMedia(ws, ws.owner, 'sticker', 'image/png', 20, '<url-sticker-new>');
    ws.stickerWrongKind = await addMedia(ws, ws.owner, 'emoji', 'image/png', 20, '<url-sticker-kind>');
    ws.stickerAudio = await addMedia(ws, ws.owner, 'sticker', 'audio/mpeg', 20, '<url-sticker-audio>');
    ws.soundNewMedia = await addMedia(ws, ws.owner, 'sound', 'audio/mpeg', 20, '<url-sound-new>');
    ws.soundWrongKind = await addMedia(ws, ws.owner, 'emoji', 'audio/mpeg', 20, '<url-sound-kind>');
    ws.soundImage = await addMedia(ws, ws.owner, 'sound', 'image/png', 20, '<url-sound-image>');
  }

  /* automod */
  await call('automod signed out', 'GET', automodPath, { signedOut: true });
  await call('automod outsider', 'GET', automodPath, { who: 'outsider' });
  const automodEmpty = await call('automod empty', 'GET', automodPath);
  assert.deepEqual(automodEmpty.rust.body, { rules: [] }, 'automod empty list');
  const ruleKeyword = await call('automod create keyword', 'POST', automodPath, {
    body: { name: 'Bad words', kind: 'keyword', words: ['bad', 'Bad', ' worse '], action: 'block' },
  });
  nodeWs.ruleKeyword = ruleKeyword.node.body.rule.id;
  rustWs.ruleKeyword = ruleKeyword.rust.body.rule.id;
  markIds('<automod-keyword>', nodeWs.ruleKeyword, rustWs.ruleKeyword);
  assert.deepEqual(ruleKeyword.rust.body.rule.words, ['bad', 'worse'], 'automod words');
  assert.equal(ruleKeyword.rust.body.rule.enabled, true, 'automod default enabled');
  const ruleMentions = await call('automod create mentions', 'POST', automodPath, {
    body: { name: 'Pings', kind: 'mentions', threshold: '4', action: 'timeout', timeoutMinutes: 300 },
  });
  nodeWs.ruleMentions = ruleMentions.node.body.rule.id;
  rustWs.ruleMentions = ruleMentions.rust.body.rule.id;
  markIds('<automod-mentions>', nodeWs.ruleMentions, rustWs.ruleMentions);
  const ruleLink = await call('automod create link', 'POST', automodPath, {
    body: { name: 'Links', kind: 'link', action: 'alert', enabled: false },
  });
  nodeWs.ruleLink = ruleLink.node.body.rule.id;
  rustWs.ruleLink = ruleLink.rust.body.rule.id;
  markIds('<automod-link>', nodeWs.ruleLink, rustWs.ruleLink);
  assert.equal(ruleLink.rust.body.rule.enabled, false, 'automod link disabled');
  assert.equal(ruleLink.rust.body.rule.timeoutMinutes, null, 'automod no timeout');
  const automodErrors = [
    ['automod create signed out', 'POST', automodPath, { signedOut: true, body: { name: 'X', kind: 'link', action: 'block' } }],
    ['automod create member', 'POST', automodPath, { who: 'member', body: { name: 'X', kind: 'link', action: 'block' } }],
    ['automod create outsider', 'POST', automodPath, { who: 'outsider', body: { name: 'X', kind: 'link', action: 'block' } }],
    ['automod create no name', 'POST', automodPath, { body: { kind: 'link', action: 'block' } }],
    ['automod create bad name', 'POST', automodPath, { body: { name: 'Bad <name>', kind: 'link', action: 'block' } }],
    ['automod create bad kind', 'POST', automodPath, { body: { name: 'X', kind: 'nope', action: 'block' } }],
    ['automod create bad action', 'POST', automodPath, { body: { name: 'X', kind: 'link', action: 'nope' } }],
    ['automod create empty words', 'POST', automodPath, { body: { name: 'X', kind: 'keyword', words: ' , ', action: 'block' } }],
    ['automod create bad threshold low', 'POST', automodPath, { body: { name: 'X', kind: 'mentions', threshold: 1, action: 'block' } }],
    ['automod create bad threshold high', 'POST', automodPath, { body: { name: 'X', kind: 'mentions', threshold: 26, action: 'block' } }],
    ['automod create bad threshold fraction', 'POST', automodPath, { body: { name: 'X', kind: 'mentions', threshold: 2.5, action: 'block' } }],
    ['automod create bad timeout', 'POST', automodPath, { body: { name: 'X', kind: 'link', action: 'timeout', timeoutMinutes: 5 } }],
    ['automod patch member', 'PATCH', rulePath('ruleKeyword'), { who: 'member', body: { name: 'X' } }],
    ['automod patch outsider', 'PATCH', rulePath('ruleKeyword'), { who: 'outsider', body: { name: 'X' } }],
    ['automod patch unknown', 'PATCH', `/api/guilds/${crypto.randomUUID()}/automod/${crypto.randomUUID()}`, { body: { name: 'X' } }],
    ['automod delete member', 'DELETE', rulePath('ruleKeyword'), { who: 'member' }],
    ['automod delete unknown', 'DELETE', `/api/guilds/${crypto.randomUUID()}/automod/${crypto.randomUUID()}`],
  ];
  for (const [label, method, pathFn, options] of automodErrors) {
    await call(label, method, pathFn, options);
  }
  // The outsider error is checked against the real guild for non-members.
  await call('automod patch outsider real', 'PATCH', rulePath('ruleKeyword'), {
    who: 'outsider',
    body: { name: 'X' },
  });
  await call('automod patch keyword fields', 'PATCH', rulePath('ruleKeyword'), {
    body: { name: 'Bad phrases', words: ['bad', 'worse', 'worst'], action: 'timeout', timeoutMinutes: 1440 },
  });
  await call('automod patch mentions fields', 'PATCH', rulePath('ruleMentions'), {
    body: { threshold: 8, enabled: false },
  });
  await call('automod patch kind without words', 'PATCH', rulePath('ruleLink'), {
    body: { kind: 'keyword' },
  });
  await call('automod patch enabled', 'PATCH', rulePath('ruleLink'), {
    body: { enabled: true, timeoutMinutes: null },
  });
  await call('automod list after edits', 'GET', automodPath);
  await call('automod delete rule', 'DELETE', rulePath('ruleLink'));
  await call('automod delete rule again', 'DELETE', rulePath('ruleLink'));
  await call('automod list after delete', 'GET', automodPath);
  for (const ws of [nodeWs, rustWs]) {
    const base = Date.now() + 10;
    for (let index = 0; index < 23; index += 1) {
      await client.query(
        'INSERT INTO guild_automod_rules (id, guild_id, name, kind, words, threshold, action, timeout_minutes, enabled, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10)',
        [crypto.randomUUID(), ws.guildId, `Seed ${index}`, 'link', '', 5, 'alert', null, ws.owner.id, base + index],
      );
    }
  }
  await call('automod rule limit', 'POST', automodPath, {
    body: { name: 'One too many', kind: 'link', action: 'block' },
  });

  /* emojis */
  await call('emojis signed out', 'GET', emojiPath, { signedOut: true });
  await call('emojis outsider', 'GET', emojiPath, { who: 'outsider' });
  await call('emojis member list', 'GET', emojiPath, { who: 'member' });
  const emojiList = await call('emojis list', 'GET', emojiPath);
  assert.equal(emojiList.rust.body.emojis.length, 1, 'emoji seed count');
  await call('emoji create member', 'POST', emojiPath, {
    who: 'member',
    nodeBody: { name: 'Party_Time', mediaId: nodeWs.emojiNewMedia },
    rustBody: { name: 'Party_Time', mediaId: rustWs.emojiNewMedia },
  });
  const emojiErrors = [
    ['emoji create short name', { name: 'x' }],
    ['emoji create bad name', { name: 'bad-name' }],
    ['emoji create long name', { name: 'a'.repeat(25) }],
    ['emoji create missing name', {}],
    ['emoji create bad media', { name: 'party_time', mediaId: 'nope' }],
  ];
  for (const [label, body] of emojiErrors) {
    await call(label, 'POST', emojiPath, {
      nodeBody: { ...body, mediaId: body.mediaId ?? nodeWs.emojiNewMedia },
      rustBody: { ...body, mediaId: body.mediaId ?? rustWs.emojiNewMedia },
    });
  }
  await call('emoji create not own media', 'POST', emojiPath, {
    nodeBody: { name: 'party_time', mediaId: nodeWs.memberEmojiMedia },
    rustBody: { name: 'party_time', mediaId: rustWs.memberEmojiMedia },
  });
  await call('emoji create wrong kind media', 'POST', emojiPath, {
    nodeBody: { name: 'party_time', mediaId: nodeWs.emojiWrongKind },
    rustBody: { name: 'party_time', mediaId: rustWs.emojiWrongKind },
  });
  await call('emoji create audio media', 'POST', emojiPath, {
    nodeBody: { name: 'party_time', mediaId: nodeWs.emojiAudio },
    rustBody: { name: 'party_time', mediaId: rustWs.emojiAudio },
  });
  const emojiCreated = await call('emoji create', 'POST', emojiPath, {
    nodeBody: { name: 'Party_Time', mediaId: nodeWs.emojiNewMedia },
    rustBody: { name: 'Party_Time', mediaId: rustWs.emojiNewMedia },
  });
  nodeWs.emojiNewId = emojiCreated.node.body.emoji.id;
  rustWs.emojiNewId = emojiCreated.rust.body.emoji.id;
  markIds('<emoji-new>', nodeWs.emojiNewId, rustWs.emojiNewId);
  await call('emoji create duplicate', 'POST', emojiPath, {
    nodeBody: { name: 'wave', mediaId: nodeWs.emojiNewMedia },
    rustBody: { name: 'wave', mediaId: rustWs.emojiNewMedia },
  });
  await call('emoji patch member', 'PATCH', emojiItemPath('emojiNewId'), {
    who: 'member',
    body: { name: 'Wave_2' },
  });
  await call('emoji patch bad name', 'PATCH', emojiItemPath('emojiNewId'), { body: { name: 'x' } });
  await call('emoji patch unknown', 'PATCH', `/api/guilds/${crypto.randomUUID()}/emojis/${crypto.randomUUID()}`, {
    body: { name: 'Wave_2' },
  });
  await call('emoji patch unknown real guild', 'PATCH', (ws) => `/api/guilds/${ws.guildId}/emojis/${crypto.randomUUID()}`, {
    body: { name: 'Wave_2' },
  });
  await call('emoji rename', 'PATCH', emojiItemPath('emojiNewId'), { body: { name: 'Wave_2' } });
  await call('emoji rename duplicate', 'PATCH', emojiItemPath('emojiNewId'), {
    body: { name: 'wave' },
  });
  await call('emoji order member', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    who: 'member',
    nodeBody: { ids: [nodeWs.emojiId, nodeWs.emojiNewId] },
    rustBody: { ids: [rustWs.emojiId, rustWs.emojiNewId] },
  });
  await call('emoji order missing', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    nodeBody: { ids: [nodeWs.emojiId] },
    rustBody: { ids: [rustWs.emojiId] },
  });
  await call('emoji order extra', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    nodeBody: { ids: [nodeWs.emojiId, nodeWs.emojiNewId, crypto.randomUUID()] },
    rustBody: { ids: [rustWs.emojiId, rustWs.emojiNewId, crypto.randomUUID()] },
  });
  await call('emoji order duplicate', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    nodeBody: { ids: [nodeWs.emojiId, nodeWs.emojiId] },
    rustBody: { ids: [rustWs.emojiId, rustWs.emojiId] },
  });
  await call('emoji order string', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    body: { ids: 'nope' },
  });
  await call('emoji order valid', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    nodeBody: { ids: [nodeWs.emojiNewId, nodeWs.emojiId] },
    rustBody: { ids: [rustWs.emojiNewId, rustWs.emojiId] },
  });
  await call('emoji list after order', 'GET', emojiPath);
  await call('emoji order back', 'PUT', (ws) => `/api/guilds/${ws.guildId}/emojis/order`, {
    nodeBody: { ids: [nodeWs.emojiId, nodeWs.emojiNewId] },
    rustBody: { ids: [rustWs.emojiId, rustWs.emojiNewId] },
  });
  await call('emoji delete member', 'DELETE', emojiItemPath('emojiNewId'), { who: 'member' });
  await call('emoji delete unknown', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/emojis/${crypto.randomUUID()}`);
  await call('emoji delete created', 'DELETE', emojiItemPath('emojiNewId'));
  assert.equal(await mediaCount(nodeWs.emojiNewMedia), 0, 'Node emoji media released');
  assert.equal(await mediaCount(rustWs.emojiNewMedia), 0, 'Rust emoji media released');
  await call('emoji delete created again', 'DELETE', emojiItemPath('emojiNewId'));
  await call('emoji list after delete', 'GET', emojiPath);

  /* stickers */
  await call('stickers signed out', 'GET', stickerPath, { signedOut: true });
  await call('stickers outsider', 'GET', stickerPath, { who: 'outsider' });
  await call('stickers member list', 'GET', stickerPath, { who: 'member' });
  await call('sticker create member', 'POST', stickerPath, {
    who: 'member',
    nodeBody: { name: 'game_night', mediaId: nodeWs.stickerNewMedia },
    rustBody: { name: 'game_night', mediaId: rustWs.stickerNewMedia },
  });
  for (const [label, body] of [
    ['sticker create short name', { name: 'x' }],
    ['sticker create bad name', { name: 'bad-name' }],
    ['sticker create missing name', {}],
    ['sticker create bad media', { name: 'game_night', mediaId: 'nope' }],
  ]) {
    await call(label, 'POST', stickerPath, {
      nodeBody: { ...body, mediaId: body.mediaId ?? nodeWs.stickerNewMedia },
      rustBody: { ...body, mediaId: body.mediaId ?? rustWs.stickerNewMedia },
    });
  }
  await call('sticker create not own media', 'POST', stickerPath, {
    nodeBody: { name: 'game_night', mediaId: nodeWs.memberEmojiMedia },
    rustBody: { name: 'game_night', mediaId: rustWs.memberEmojiMedia },
  });
  await call('sticker create wrong kind media', 'POST', stickerPath, {
    nodeBody: { name: 'game_night', mediaId: nodeWs.stickerWrongKind },
    rustBody: { name: 'game_night', mediaId: rustWs.stickerWrongKind },
  });
  await call('sticker create audio media', 'POST', stickerPath, {
    nodeBody: { name: 'game_night', mediaId: nodeWs.stickerAudio },
    rustBody: { name: 'game_night', mediaId: rustWs.stickerAudio },
  });
  const stickerCreated = await call('sticker create', 'POST', stickerPath, {
    nodeBody: { name: 'Game_Night', description: '  Game   night\nfun ', mediaId: nodeWs.stickerNewMedia },
    rustBody: { name: 'Game_Night', description: '  Game   night\nfun ', mediaId: rustWs.stickerNewMedia },
  });
  nodeWs.stickerNewId = stickerCreated.node.body.sticker.id;
  rustWs.stickerNewId = stickerCreated.rust.body.sticker.id;
  markIds('<sticker-new>', nodeWs.stickerNewId, rustWs.stickerNewId);
  assert.equal(stickerCreated.rust.body.sticker.description, 'Game night fun', 'sticker description');
  await call('sticker create duplicate', 'POST', stickerPath, {
    nodeBody: { name: 'party', mediaId: nodeWs.stickerNewMedia },
    rustBody: { name: 'party', mediaId: rustWs.stickerNewMedia },
  });
  await call('sticker patch member', 'PATCH', stickerItemPath('stickerNewId'), {
    who: 'member',
    body: { name: 'game_time' },
  });
  await call('sticker patch bad name', 'PATCH', stickerItemPath('stickerNewId'), { body: { name: 'x' } });
  await call('sticker patch unknown', 'PATCH', (ws) => `/api/guilds/${ws.guildId}/stickers/${crypto.randomUUID()}`, {
    body: { name: 'game_time' },
  });
  await call('sticker patch name', 'PATCH', stickerItemPath('stickerNewId'), {
    body: { name: 'game_time' },
  });
  await call('sticker patch description', 'PATCH', stickerItemPath('stickerNewId'), {
    body: { description: '  New   desc ' },
  });
  await call('sticker patch duplicate', 'PATCH', stickerItemPath('stickerNewId'), {
    body: { name: 'party' },
  });
  await call('sticker delete member', 'DELETE', stickerItemPath('stickerNewId'), { who: 'member' });
  await call('sticker delete unknown', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/stickers/${crypto.randomUUID()}`);
  await call('sticker delete created', 'DELETE', stickerItemPath('stickerNewId'));
  assert.equal(await mediaCount(nodeWs.stickerNewMedia), 0, 'Node sticker media released');
  assert.equal(await mediaCount(rustWs.stickerNewMedia), 0, 'Rust sticker media released');
  await call('sticker delete created again', 'DELETE', stickerItemPath('stickerNewId'));
  await call('stickers list after delete', 'GET', stickerPath);

  /* sounds */
  await call('sounds signed out', 'GET', soundPath, { signedOut: true });
  await call('sounds outsider', 'GET', soundPath, { who: 'outsider' });
  await call('sounds member list', 'GET', soundPath, { who: 'member' });
  await call('sound create member', 'POST', soundPath, {
    who: 'member',
    nodeBody: { name: 'air horn', mediaId: nodeWs.soundNewMedia },
    rustBody: { name: 'air horn', mediaId: rustWs.soundNewMedia },
  });
  for (const [label, body] of [
    ['sound create bad name', { name: '!' }],
    ['sound create short name', { name: ' a ' }],
    ['sound create missing name', {}],
    ['sound create bad media', { name: 'air horn', mediaId: 'nope' }],
  ]) {
    await call(label, 'POST', soundPath, {
      nodeBody: { ...body, mediaId: body.mediaId ?? nodeWs.soundNewMedia },
      rustBody: { ...body, mediaId: body.mediaId ?? rustWs.soundNewMedia },
    });
  }
  await call('sound create not own media', 'POST', soundPath, {
    nodeBody: { name: 'air horn', mediaId: nodeWs.memberEmojiMedia },
    rustBody: { name: 'air horn', mediaId: rustWs.memberEmojiMedia },
  });
  await call('sound create wrong kind media', 'POST', soundPath, {
    nodeBody: { name: 'air horn', mediaId: nodeWs.soundWrongKind },
    rustBody: { name: 'air horn', mediaId: rustWs.soundWrongKind },
  });
  await call('sound create image media', 'POST', soundPath, {
    nodeBody: { name: 'air horn', mediaId: nodeWs.soundImage },
    rustBody: { name: 'air horn', mediaId: rustWs.soundImage },
  });
  const soundCreated = await call('sound create', 'POST', soundPath, {
    nodeBody: { name: '  Air   Horn ', mediaId: nodeWs.soundNewMedia },
    rustBody: { name: '  Air   Horn ', mediaId: rustWs.soundNewMedia },
  });
  nodeWs.soundNewId = soundCreated.node.body.sound.id;
  rustWs.soundNewId = soundCreated.rust.body.sound.id;
  markIds('<sound-new>', nodeWs.soundNewId, rustWs.soundNewId);
  assert.equal(soundCreated.rust.body.sound.name, 'air horn', 'sound name');
  await call('sound create duplicate', 'POST', soundPath, {
    nodeBody: { name: 'ding', mediaId: nodeWs.soundNewMedia },
    rustBody: { name: 'ding', mediaId: rustWs.soundNewMedia },
  });
  await call('sound patch member', 'PATCH', soundItemPath('soundNewId'), {
    who: 'member',
    body: { name: 'air_horn-2' },
  });
  await call('sound patch bad name', 'PATCH', soundItemPath('soundNewId'), { body: { name: '!' } });
  await call('sound patch unknown', 'PATCH', (ws) => `/api/guilds/${ws.guildId}/sounds/${crypto.randomUUID()}`, {
    body: { name: 'air_horn-2' },
  });
  await call('sound patch name', 'PATCH', soundItemPath('soundNewId'), {
    body: { name: 'Air_Horn-2' },
  });
  await call('sound patch duplicate', 'PATCH', soundItemPath('soundNewId'), {
    body: { name: 'ding' },
  });
  await call('sound delete member', 'DELETE', soundItemPath('soundNewId'), { who: 'member' });
  await call('sound delete unknown', 'DELETE', (ws) => `/api/guilds/${ws.guildId}/sounds/${crypto.randomUUID()}`);
  await call('sound delete created', 'DELETE', soundItemPath('soundNewId'));
  assert.equal(await mediaCount(nodeWs.soundNewMedia), 0, 'Node sound media released');
  assert.equal(await mediaCount(rustWs.soundNewMedia), 0, 'Rust sound media released');
  await call('sound delete created again', 'DELETE', soundItemPath('soundNewId'));
  await call('sounds list after delete', 'GET', soundPath);
  assert.deepEqual(
    await guildAuditRows(nodeWs.guildId),
    await guildAuditRows(rustWs.guildId),
    'asset and automod audit rows',
  );
  console.log('ok  automod, emoji, sticker and sound routes: Node and Rust match');
}

async function compareChannelFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'cn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'cr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false } = options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: (value, side) => wsFor(side).normalize(value),
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
  };
  const categoryNewPath = (ws) => `/api/categories/${ws.newCategoryId}`;
  const channelNewPath = (ws) => `/api/channels/${ws.chatId}`;
  const channelSuffix = (key, suffix) => (ws) => `/api/channels/${ws[key]}${suffix}`;
  const categoriesCreate = (ws) => `/api/guilds/${ws.guildId}/categories`;
  const channelsCreate = (ws) => `/api/guilds/${ws.guildId}/channels`;

  await call('category create signed out', 'POST', categoriesCreate, {
    signedOut: true,
    body: { name: 'Text' },
  });
  await call('category create member forbidden', 'POST', categoriesCreate, {
    who: 'member',
    body: { name: 'Text' },
  });
  await call('category create blank name', 'POST', categoriesCreate, {
    body: { name: '   ' },
  });
  const categoryCreated = await call('category create', 'POST', categoriesCreate, {
    body: { name: '  Text  ' },
  });
  const nodeCategoryId = categoryCreated.node.body.category.id;
  const rustCategoryId = categoryCreated.rust.body.category.id;
  markIds('<category-new>', nodeCategoryId, rustCategoryId);
  nodeWs.newCategoryId = nodeCategoryId;
  rustWs.newCategoryId = rustCategoryId;
  for (const [side, body] of [
    ['Node', categoryCreated.node.body.category],
    ['Rust', categoryCreated.rust.body.category],
  ]) {
    assert.equal(body.name, 'Text', `${side} category name`);
    assert.equal(body.position, 3, `${side} category position`);
  }
  await call('category patch fields', 'PATCH', categoryNewPath, {
    body: { name: 'Voice', position: 3.9 },
  });
  await call('category patch blank name', 'PATCH', categoryNewPath, {
    body: { name: '  ', position: -1 },
  });
  await call('category patch bad position', 'PATCH', categoryNewPath, {
    body: { position: 'bad' },
  });
  await call('category patch negative position', 'PATCH', categoryNewPath, {
    body: { position: -1 },
  });
  await call('category patch null position', 'PATCH', categoryNewPath, {
    body: { position: null },
  });
  await call('category patch unknown', 'PATCH', `/api/categories/${crypto.randomUUID()}`, {
    body: { name: 'Nope' },
  });

  await call('channel create signed out', 'POST', channelsCreate, {
    signedOut: true,
    body: { name: 'chat' },
  });
  await call('channel create member forbidden', 'POST', channelsCreate, {
    who: 'member',
    body: { name: 'chat' },
  });
  await call('channel create bad name', 'POST', channelsCreate, {
    body: { name: '!!!' },
  });
  const chatCreated = await call('channel create text', 'POST', channelsCreate, {
    nodeBody: {
      name: '  Chat  Room! ',
      categoryId: nodeWs.newCategoryId,
      forumTags: ['ignored'],
    },
    rustBody: {
      name: '  Chat  Room! ',
      categoryId: rustWs.newCategoryId,
      forumTags: ['ignored'],
    },
  });
  const nodeChatId = chatCreated.node.body.channel.id;
  const rustChatId = chatCreated.rust.body.channel.id;
  markIds('<channel-new>', nodeChatId, rustChatId);
  nodeWs.chatId = nodeChatId;
  rustWs.chatId = rustChatId;
  for (const [side, body] of [
    ['Node', chatCreated.node.body.channel],
    ['Rust', chatCreated.rust.body.channel],
  ]) {
    assert.equal(body.name, 'chat-room', `${side} channel name`);
    assert.equal(body.type, 'text', `${side} channel type`);
    assert.equal(body.topic, '', `${side} channel topic`);
    assert.deepEqual(body.forumTags, [], `${side} text channel tags`);
  }
  const voiceCreated = await call('channel create voice', 'POST', channelsCreate, {
    body: { name: '  Gaming  Voice ', type: 'voice' },
  });
  const nodeVoiceNewId = voiceCreated.node.body.channel.id;
  const rustVoiceNewId = voiceCreated.rust.body.channel.id;
  markIds('<channel-voice2>', nodeVoiceNewId, rustVoiceNewId);
  nodeWs.voiceNewId = nodeVoiceNewId;
  rustWs.voiceNewId = rustVoiceNewId;
  await call('channel create stage', 'POST', channelsCreate, {
    body: { name: 'Stage One', type: 'stage' },
  });
  const forumCreated = await call('channel create forum', 'POST', channelsCreate, {
    body: { name: 'Help Forum', type: 'forum', forumTags: ['Help', 'help', ' News '] },
  });
  const nodeForumNewId = forumCreated.node.body.channel.id;
  const rustForumNewId = forumCreated.rust.body.channel.id;
  markIds('<channel-forum2>', nodeForumNewId, rustForumNewId);
  nodeWs.forumNewId = nodeForumNewId;
  rustWs.forumNewId = rustForumNewId;
  for (const [side, body] of [
    ['Node', forumCreated.node.body.channel],
    ['Rust', forumCreated.rust.body.channel],
  ]) {
    assert.deepEqual(body.forumTags, ['Help', 'News'], `${side} forum tags`);
  }
  await call('channel create forum bad tags', 'POST', channelsCreate, {
    body: { name: 'Bad Forum', type: 'forum', forumTags: 'Help' },
  });
  await call('channel create forum long tag', 'POST', channelsCreate, {
    body: { name: 'Long Tag', type: 'forum', forumTags: ['a'.repeat(25)] },
  });
  await call('channel create forum too many tags', 'POST', channelsCreate, {
    body: {
      name: 'Many Tags',
      type: 'forum',
      forumTags: Array.from({ length: 11 }, (_, index) => `tag${index}`),
    },
  });
  await call('channel create unknown category', 'POST', channelsCreate, {
    body: { name: 'Bad Category', categoryId: crypto.randomUUID() },
  });
  await call('channel create loose category', 'POST', channelsCreate, {
    body: { name: 'Loose', categoryId: 'not-a-uuid' },
  });

  await call('channel patch signed out', 'PATCH', channelNewPath, {
    signedOut: true,
    body: { name: 'No' },
  });
  await call('channel patch member forbidden', 'PATCH', channelNewPath, {
    who: 'member',
    body: { name: 'No' },
  });
  await call('channel patch unknown', 'PATCH', `/api/channels/${crypto.randomUUID()}`, {
    body: { name: 'No' },
  });
  await call('channel patch non-string name', 'PATCH', channelNewPath, {
    body: { name: 5 },
  });
  await call('channel patch text with forum tags', 'PATCH', channelNewPath, {
    body: { name: 'New Chat', topic: '  Topic  here  ', forumTags: [] },
  });
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await client.query('SELECT name, topic FROM channels WHERE id = $1', [ws.chatId]);
    assert.deepEqual(
      row.rows[0],
      { name: 'new-chat', topic: 'Topic here' },
      `${side} partial channel save before tag error`,
    );
  }
  await call('channel patch topic', 'PATCH', channelNewPath, {
    body: { topic: ' Notes ' },
  });
  await call('channel patch forum', 'PATCH', channelSuffix('forumNewId', ''), {
    body: { name: 'Forum Two', topic: ' Notes ', forumTags: ['A', 'B', 'a'] },
  });
  await call('channel patch forum clear tags', 'PATCH', channelSuffix('forumNewId', ''), {
    body: { forumTags: null },
  });
  await call('channel patch bad category', 'PATCH', channelNewPath, {
    body: { categoryId: 'bad' },
  });
  await call('channel patch unknown category', 'PATCH', channelNewPath, {
    body: { categoryId: crypto.randomUUID() },
  });
  const channelPosition = await call('channel patch position', 'PATCH', channelNewPath, {
    body: { position: 7 },
  });
  for (const [side, ws, body] of [
    ['Node', nodeWs, channelPosition.node.body.channel],
    ['Rust', rustWs, channelPosition.rust.body.channel],
  ]) {
    const row = await client.query('SELECT position FROM channels WHERE id = $1', [ws.chatId]);
    assert.equal(row.rows[0]?.position, 7, `${side} channel position is saved`);
    assert.equal(body.position, 7, `${side} channel payload has its position`);
  }
  await call('channel patch bad position', 'PATCH', channelNewPath, {
    body: { position: -1 },
  });
  await call('channel patch fraction position', 'PATCH', channelNewPath, {
    body: { position: 1.5 },
  });
  await call('channel patch huge position', 'PATCH', channelNewPath, {
    body: { position: 2147483648 },
  });
  await call('channel patch string position', 'PATCH', channelNewPath, {
    body: { position: '7' },
  });
  await call('channel patch null position', 'PATCH', channelNewPath, {
    body: { position: null },
  });
  await call('channel patch bool position', 'PATCH', channelNewPath, {
    body: { position: true },
  });

  const permissionsPath = channelSuffix('generalId', '/permissions');
  await call('channel permissions signed out', 'GET', permissionsPath, { signedOut: true });
  await call('channel permissions member', 'GET', permissionsPath, { who: 'member' });
  await call('channel permissions outsider', 'GET', permissionsPath, { who: 'outsider' });
  await call('channel permissions hidden member', 'GET', channelSuffix('hiddenId', '/permissions'), {
    who: 'member',
  });
  await call('channel permissions unknown', 'GET', `/api/channels/${crypto.randomUUID()}/permissions`);
  await call('channel permissions put member forbidden', 'PUT', permissionsPath, {
    who: 'member',
    body: { roleId: 'member', allow: [] },
  });
  await call('channel permissions put admin role', 'PUT', permissionsPath, {
    body: { roleId: 'admin', allow: [] },
  });
  await call('channel permissions put unknown role', 'PUT', permissionsPath, {
    body: { roleId: 'missing-role', allow: [] },
  });
  const overridePut = await call('channel permissions put role', 'PUT', permissionsPath, {
    nodeBody: {
      roleId: nodeWs.roleId,
      allow: ['sendMessages', 'manageGuild', 'sendMessages'],
      deny: ['viewChannel', 'bogus'],
    },
    rustBody: {
      roleId: rustWs.roleId,
      allow: ['sendMessages', 'manageGuild', 'sendMessages'],
      deny: ['viewChannel', 'bogus'],
    },
  });
  for (const [side, body] of [
    ['Node', overridePut.node.body.override],
    ['Rust', overridePut.rust.body.override],
  ]) {
    assert.deepEqual(body.allow, ['sendMessages', 'sendMessages'], `${side} override allow`);
    assert.deepEqual(body.deny, ['viewChannel'], `${side} override deny`);
  }
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await client.query(
      'SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2',
      [ws.generalId, ws.roleId],
    );
    assert.deepEqual(row.rows[0], { allow: 1, deny: 128 }, `${side} override row`);
  }
  await call('channel permissions after deny', 'GET', permissionsPath, { who: 'member' });
  await call('channel permissions owner view', 'GET', permissionsPath);
  await call('channel permissions clear member override', 'PUT', permissionsPath, {
    body: { roleId: 'member', allow: [], deny: [] },
  });
  await call('channel permissions clear role override', 'PUT', permissionsPath, {
    nodeBody: { roleId: nodeWs.roleId, allow: [], deny: [] },
    rustBody: { roleId: rustWs.roleId, allow: [], deny: [] },
  });
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await client.query(
      'SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2',
      [ws.generalId, ws.roleId],
    );
    assert.equal(row.rowCount, 0, `${side} cleared override row`);
  }
  await call('channel permissions restored', 'GET', permissionsPath, { who: 'member' });

  await call('category delete', 'DELETE', categoryNewPath);
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await client.query('SELECT category_id FROM channels WHERE id = $1', [ws.chatId]);
    assert.equal(row.rows[0].category_id, null, `${side} category delete clears channel link`);
  }
  await call('channel patch category after delete', 'PATCH', channelNewPath, {
    nodeBody: { categoryId: nodeWs.categoryTextId },
    rustBody: { categoryId: rustWs.categoryTextId },
  });
  await call('channel patch clear category', 'PATCH', channelNewPath, {
    body: { categoryId: null },
  });

  await call('channel delete member forbidden', 'DELETE', channelSuffix('voiceId', ''), {
    who: 'member',
  });
  await call('channel delete voice', 'DELETE', channelSuffix('voiceId', ''));
  for (const [side, ws] of [
    ['Node', nodeWs],
    ['Rust', rustWs],
  ]) {
    const row = await client.query('SELECT channel_id, location FROM guild_events WHERE id = $1', [
      ws.eventId,
    ]);
    assert.deepEqual(
      row.rows[0],
      { channel_id: null, location: 'Removed channel' },
      `${side} event moved after channel delete`,
    );
    const gone = await client.query('SELECT id FROM channels WHERE id = $1', [ws.voiceId]);
    assert.equal(gone.rowCount, 0, `${side} voice channel deleted`);
  }

  // A fresh guild keeps at least one text channel.
  const fresh = await call('channel limit guild create', 'POST', '/api/guilds', {
    body: { name: 'Fresh Server' },
  });
  const nodeFreshId = fresh.node.body.guild.id;
  const rustFreshId = fresh.rust.body.guild.id;
  nodeWs.known[nodeFreshId] = '<fresh-guild>';
  rustWs.known[rustFreshId] = '<fresh-guild>';
  // Delete text channels through the API on each side, then try the last.
  for (const [side, ws, guildId, guildBody] of [
    ['Node', nodeWs, nodeFreshId, fresh.node.body.guild],
    ['Rust', rustWs, rustFreshId, fresh.rust.body.guild],
  ]) {
    const textChannels = guildBody.channels.filter((channel) => channel.type === 'text');
    for (const channel of textChannels.slice(1)) {
      const response = await requestApi(
        side === 'Node' ? nodePort : rustPort,
        `/api/channels/${channel.id}`,
        { method: 'DELETE', headers: { cookie: ws.owner.cookie } },
      );
      assert.equal(response.status, 200, `${side} delete fresh text channel`);
    }
    const last = await requestApi(
      side === 'Node' ? nodePort : rustPort,
      `/api/channels/${textChannels[0].id}`,
      { method: 'DELETE', headers: { cookie: ws.owner.cookie } },
    );
    assert.equal(last.status, 400, `${side} last text channel kept`);
    assert.deepEqual(last.body, { error: 'Keep at least one text channel.' });
  }
  for (const [side, guildId] of [
    ['Node', nodeFreshId],
    ['Rust', rustFreshId],
  ]) {
    const remaining = await client.query(
      "SELECT COUNT(*)::int AS n FROM channels WHERE guild_id = $1 AND type = 'text'",
      [guildId],
    );
    assert.equal(remaining.rows[0].n, 1, `${side} fresh guild keeps one text channel`);
  }

  // The owner's two-factor rule blocks an admin without two-factor.
  await call(
    'channel two-factor enable rule',
    'PATCH',
    (ws) => `/api/guilds/${ws.guildId}/admin-2fa`,
    { body: { require: true } },
  );
  await call('channel two-factor admin blocked', 'POST', channelsCreate, {
    who: 'admin',
    body: { name: 'blocked' },
  });
  await call('category two-factor admin create blocked', 'POST', categoriesCreate, {
    who: 'admin',
    body: { name: 'Blocked' },
  });
  await call(
    'category two-factor admin patch blocked',
    'PATCH',
    (ws) => `/api/categories/${ws.categoryTextId}`,
    { who: 'admin', body: { name: 'Blocked' } },
  );
  await call(
    'category two-factor admin delete blocked',
    'DELETE',
    (ws) => `/api/categories/${ws.categoryOtherId}`,
    { who: 'admin' },
  );
  await call('channel two-factor admin patch blocked', 'PATCH', channelSuffix('chatId', ''), {
    who: 'admin',
    body: { name: 'Blocked' },
  });
  await call('channel two-factor admin delete blocked', 'DELETE', channelSuffix('chatId', ''), {
    who: 'admin',
  });
  await call(
    'override two-factor admin put blocked',
    'PUT',
    (ws) => `/api/channels/${ws.generalId}/permissions`,
    {
      who: 'admin',
      nodeBody: { roleId: nodeWs.roleId, allow: ['sendMessages'], deny: [] },
      rustBody: { roleId: rustWs.roleId, allow: ['sendMessages'], deny: [] },
    },
  );
  for (const ws of [nodeWs, rustWs]) {
    await client.query('UPDATE users SET totp_enabled = TRUE WHERE id = $1', [ws.admin.id]);
  }
  await call('channel two-factor admin allowed', 'POST', channelsCreate, {
    who: 'admin',
    body: { name: 'allowed' },
  });
  assert.deepEqual(
    await guildAuditRows(nodeWs.guildId),
    await guildAuditRows(rustWs.guildId),
    'channel audit rows differ between Node and Rust',
  );
  console.log('ok  category, channel and override routes: Node and Rust match');
}

async function compareDmFlows(nodePort, rustPort, cleanupUsernames, stamp) {
  const nodeWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'dmn');
  const rustWs = await seedGuildWorkspace(cleanupUsernames, stamp, 'dmr');
  const wsFor = (side) => (side === 'node' ? nodeWs : rustWs);
  const pause = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
  const call = (label, method, pathFn, options = {}) => {
    const { who = 'owner', body, nodeBody, rustBody, signedOut = false } = options;
    return compareSides(
      label,
      method,
      typeof pathFn === 'function' ? pathFn(nodeWs) : pathFn,
      typeof pathFn === 'function' ? pathFn(rustWs) : pathFn,
      {
        nodeHeaders: signedOut ? {} : { cookie: nodeWs[who].cookie },
        rustHeaders: signedOut ? {} : { cookie: rustWs[who].cookie },
        body,
        nodeBody,
        rustBody,
        normalize: (value, side) => dmNormalizeValue(wsFor(side), value),
      },
    );
  };
  const markIds = (label, nodeValue, rustValue) => {
    assert.match(nodeValue, UUID_RE, `${label}: Node id`);
    assert.match(rustValue, UUID_RE, `${label}: Rust id`);
    nodeWs.known[nodeValue] = label;
    rustWs.known[rustValue] = label;
    nodeWs[label] = nodeValue;
    rustWs[label] = rustValue;
  };
  const idsBody = (key) => ({
    nodeBody: { userId: nodeWs[key].id },
    rustBody: { userId: rustWs[key].id },
  });
  const ensureFriend = async (ws, a, b) => {
    await client.query(
      'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
      [a.id, b.id],
    );
    await client.query(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), a.id, b.id, Date.now()],
    );
  };
  const addMedia = async (ws, owner, kind, mime, size, label) => {
    const id = crypto.randomUUID();
    await client.query(
      'INSERT INTO media (id, owner_id, kind, mime, size, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, owner.id, kind, mime, size, Date.now()],
    );
    ws.known[`/api/media/${id}`] = label;
    return id;
  };
  for (const ws of [nodeWs, rustWs]) {
    ws.ownerImg = await addMedia(ws, ws.owner, 'message', 'image/png', 20, '<url-dm-img>');
    ws.memberImg = await addMedia(ws, ws.member, 'message', 'image/png', 20, '<url-dm-member-img>');
    ws.ownerFile = await addMedia(ws, ws.owner, 'file', 'application/pdf', 30, '<url-dm-file>');
    ws.badUpload = await addMedia(ws, ws.owner, 'message', 'application/pdf', 30, '<url-dm-pdf>');
  }

  /* social */
  await call('friends signed out', 'GET', '/api/friends', { signedOut: true });
  await call('friends blocks signed out', 'GET', '/api/blocks', { signedOut: true });
  const friendsEmpty = await call('friends empty', 'GET', '/api/friends');
  assert.deepEqual(friendsEmpty.rust.body, { friends: [], incoming: [], outgoing: [] });
  await call('blocks empty', 'GET', '/api/blocks');
  await call('users search signed out', 'GET', '/api/users/search?q=ab', { signedOut: true });
  await call('users search short', 'GET', '/api/users/search?q=a');
  await call('users search empty', 'GET', '/api/users/search?q=');
  await call('users search missing', 'GET', '/api/users/search');
  await call('users search self', 'GET', (ws) => `/api/users/search?q=${encodeURIComponent(ws.owner.username)}`);
  await call('users search member none', 'GET', (ws) => `/api/users/search?q=${encodeURIComponent(ws.member.username)}`);
  await call('users search admin', 'GET', (ws) => `/api/users/search?q=${encodeURIComponent(ws.admin.username)}`);
  await call('users search no match', 'GET', `/api/users/search?q=zzzz${stamp}`);
  await call('friend request signed out', 'POST', '/api/friends/request', {
    signedOut: true,
    body: { username: 'someone' },
  });
  await call('friend request missing username', 'POST', '/api/friends/request', { body: {} });
  await call('friend request self', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.owner.username },
    rustBody: { username: rustWs.owner.username },
  });
  await call('friend request unknown', 'POST', '/api/friends/request', {
    body: { username: `nobody${stamp}`.toLowerCase() },
  });
  const friendRequested = await call('friend request to member', 'POST', '/api/friends/request', {
    nodeBody: { username: `  ${nodeWs.member.username} ` },
    rustBody: { username: `  ${rustWs.member.username} ` },
  });
  await call('friend request duplicate', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.member.username },
    rustBody: { username: rustWs.member.username },
  });
  await call('friend request reverse duplicate', 'POST', '/api/friends/request', {
    who: 'member',
    nodeBody: { username: nodeWs.owner.username },
    rustBody: { username: rustWs.owner.username },
  });
  await call('friends owner outgoing', 'GET', '/api/friends');
  await call('friends member incoming', 'GET', '/api/friends', { who: 'member' });
  await call('users search pending', 'GET', (ws) => `/api/users/search?q=${encodeURIComponent(ws.member.username)}`);
  await call('friend accept wrong user', 'POST', '/api/friends/accept', idsBody('member'));
  await call('friend decline wrong user', 'POST', '/api/friends/decline', idsBody('member'));
  await call('friend accept missing user', 'POST', '/api/friends/accept', { body: {} });
  const accepted = await call('friend accept', 'POST', '/api/friends/accept', {
    who: 'member',
    nodeBody: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  assert.equal(accepted.rust.body.ok, true, 'friend accept ok');
  await call('friend accept again', 'POST', '/api/friends/accept', {
    who: 'member',
    nodeBody: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  await call('friends owner accepted', 'GET', '/api/friends');
  await call('friends member accepted', 'GET', '/api/friends', { who: 'member' });
  await call('users search friend', 'GET', (ws) => `/api/users/search?q=${encodeURIComponent(ws.member.username)}`);
  await call('friend request existing friend', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.member.username },
    rustBody: { username: rustWs.member.username },
  });
  await call('friend request to admin', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.admin.username },
    rustBody: { username: rustWs.admin.username },
  });
  await call('friends admin incoming', 'GET', '/api/friends', { who: 'admin' });
  await call('friend decline', 'POST', '/api/friends/decline', {
    who: 'admin',
    nodeBody: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  await call('friend decline again', 'POST', '/api/friends/decline', {
    who: 'admin',
    nodeBody: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  await call('friend request to bot', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.bot.username },
    rustBody: { username: rustWs.bot.username },
  });
  await call('friend accept bot', 'POST', '/api/friends/accept', {
    who: 'bot',
    nodeBody: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  await call('friend delete not friend', 'DELETE', (ws) => `/api/friends/${ws.outsider.id}`);
  await call('friend delete', 'DELETE', (ws) => `/api/friends/${ws.bot.id}`);
  await call('friend delete again', 'DELETE', (ws) => `/api/friends/${ws.bot.id}`);
  await call('block self', 'POST', (ws) => `/api/blocks/${ws.owner.id}`);
  await call('block unknown', 'POST', `/api/blocks/${crypto.randomUUID()}`);
  await call('block friend member', 'POST', (ws) => `/api/blocks/${ws.member.id}`);
  await call('blocks after block', 'GET', '/api/blocks');
  await call('friends after block', 'GET', '/api/friends');
  await call('dialog blocked dm', 'POST', '/api/dms', idsBody('member'));
  await call('unblock member', 'DELETE', (ws) => `/api/blocks/${ws.member.id}`);
  await call('unblock member again', 'DELETE', (ws) => `/api/blocks/${ws.member.id}`);
  await call('blocks after unblock', 'GET', '/api/blocks');
  await call('block admin', 'POST', (ws) => `/api/blocks/${ws.admin.id}`);
  await call('blocked friend request', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.admin.username },
    rustBody: { username: rustWs.admin.username },
  });
  await call('blocked reverse friend request', 'POST', '/api/friends/request', {
    who: 'admin',
    nodeBody: { username: nodeWs.owner.username },
    rustBody: { username: rustWs.owner.username },
  });
  await call('unblock admin', 'DELETE', (ws) => `/api/blocks/${ws.admin.id}`);

  /* pending request: owner to member */
  await call('dm create signed out', 'POST', '/api/dms', { signedOut: true, ...idsBody('member') });
  await call('dm create missing user', 'POST', '/api/dms', { body: {} });
  await call('dm create self', 'POST', '/api/dms', idsBody('owner'));
  await call('dm create unknown user', 'POST', '/api/dms', { body: { userId: crypto.randomUUID() } });
  await call('dm create outsider no shared guild', 'POST', '/api/dms', idsBody('outsider'));
  const dmRequested = await call('dm create pending request', 'POST', '/api/dms', idsBody('member'));
  markIds('<dm-req>', dmRequested.node.body.dm.id, dmRequested.rust.body.dm.id);
  nodeWs.dmReq = dmRequested.node.body.dm.id;
  rustWs.dmReq = dmRequested.rust.body.dm.id;
  for (const [side, body] of [
    ['Node', dmRequested.node.body],
    ['Rust', dmRequested.rust.body],
  ]) {
    assert.equal(body.dm.requestState, 'pending', `${side} request pending`);
    assert.equal(body.dm.requestedBy, side === 'Node' ? nodeWs.owner.id : rustWs.owner.id, `${side} requestedBy`);
    assert.equal(body.dm.lastMessage, null, `${side} no last message yet`);
    assert.equal(body.unread, 0, `${side} pending unread`);
  }
  await call('dms list owner pending empty', 'GET', '/api/dms');
  await call('dms list member pending empty', 'GET', '/api/dms', { who: 'member' });
  await call('dm send to unknown', 'POST', `/api/dms/${crypto.randomUUID()}/messages`, {
    body: { content: 'Hi' },
  });
  await call('dm send outsider into pair', 'POST', (ws) => `/api/dms/${ws.dmReq}/messages`, {
    who: 'outsider',
    body: { content: 'Hi' },
  });
  await call('dm first message signed out', 'POST', (ws) => `/api/dms/${ws.dmReq}/messages`, {
    signedOut: true,
    body: { content: 'Hi' },
  });
  const firstDm = await call('dm first message pending', 'POST', (ws) => `/api/dms/${ws.dmReq}/messages`, {
    body: { content: '  Hello   there ' },
  });
  markIds('<dm-req-msg>', firstDm.node.body.message.id, firstDm.rust.body.message.id);
  nodeWs.dmReqMsg = firstDm.node.body.message.id;
  rustWs.dmReqMsg = firstDm.rust.body.message.id;
  assert.equal(firstDm.rust.body.message.content, 'Hello   there', 'dm message text');
  assert.equal(firstDm.rust.body.message.author.id, rustWs.owner.id, 'dm author');
  await call('dm second message pending blocked', 'POST', (ws) => `/api/dms/${ws.dmReq}/messages`, {
    body: { content: 'Again' },
  });
  await call('dm typing owner pending', 'POST', (ws) => `/api/dms/${ws.dmReq}/typing`);
  await call('dm typing member pending', 'POST', (ws) => `/api/dms/${ws.dmReq}/typing`, { who: 'member' });
  await call('dms list owner pending with message', 'GET', '/api/dms');
  await call('dms list member pending with message', 'GET', '/api/dms', { who: 'member' });
  await call('dm messages member pending', 'GET', (ws) => `/api/dms/${ws.dmReq}/messages`, { who: 'member' });
  await call('dm message edit pending', 'PATCH', (ws) => `/api/dms/${ws.dmReq}/messages/${ws.dmReqMsg}`, {
    body: { content: '  Edited hello ' },
  });
  await call('dm message delete pending', 'DELETE', (ws) => `/api/dms/${ws.dmReq}/messages/${ws.dmReqMsg}`);
  await call('dm read pending', 'POST', (ws) => `/api/dms/${ws.dmReq}/read`, {
    who: 'member',
    body: { at: Date.now() + 5000 },
  });
  await call('dms list member after read', 'GET', '/api/dms', { who: 'member' });
  await call('dm decline own request', 'POST', (ws) => `/api/dms/${ws.dmReq}/decline`);
  await call('dm decline', 'POST', (ws) => `/api/dms/${ws.dmReq}/decline`, { who: 'member' });
  await call('dm decline again', 'POST', (ws) => `/api/dms/${ws.dmReq}/decline`, { who: 'member' });
  await call('dms list owner after decline', 'GET', '/api/dms');
  await call('dms list member after decline', 'GET', '/api/dms', { who: 'member' });
  await call('dm request again after denial', 'POST', '/api/dms', idsBody('member'));

  /* accepted pair: owner and admin */
  const dmAdmin = await call('dm create owner admin', 'POST', '/api/dms', idsBody('admin'));
  markIds('<dm-accept>', dmAdmin.node.body.dm.id, dmAdmin.rust.body.dm.id);
  nodeWs.dmAccept = dmAdmin.node.body.dm.id;
  rustWs.dmAccept = dmAdmin.rust.body.dm.id;
  const adminFirst = await call('dm owner first message to admin', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    body: { content: 'Hi admin' },
  });
  markIds('<dm-admin-first>', adminFirst.node.body.message.id, adminFirst.rust.body.message.id);
  nodeWs.dmAdminFirst = adminFirst.node.body.message.id;
  rustWs.dmAdminFirst = adminFirst.rust.body.message.id;
  await call('dms list admin pending', 'GET', '/api/dms', { who: 'admin' });
  await call('dm accept own request', 'POST', (ws) => `/api/dms/${ws.dmAccept}/accept`);
  const acceptedDm = await call('dm accept', 'POST', (ws) => `/api/dms/${ws.dmAccept}/accept`, {
    who: 'admin',
  });
  for (const [side, body] of [
    ['Node', acceptedDm.node.body],
    ['Rust', acceptedDm.rust.body],
  ]) {
    assert.equal(body.dm.requestState, 'accepted', `${side} accepted`);
    assert.equal(body.dm.requestedBy, null, `${side} accepted clear requester`);
    assert.equal(body.dm.requestedAt, null, `${side} accepted clear time`);
  }
  await call('dm accept again', 'POST', (ws) => `/api/dms/${ws.dmAccept}/accept`, { who: 'admin' });
  await call('dm accept unknown', 'POST', `/api/dms/${crypto.randomUUID()}/accept`, { who: 'admin' });
  await call('dm open existing accepted', 'POST', '/api/dms', idsBody('admin'));
  await pause();
  const adminReply = await call('dm admin reply', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    who: 'admin',
    body: { content: 'Reply from admin' },
  });
  markIds('<dm-admin-reply>', adminReply.node.body.message.id, adminReply.rust.body.message.id);
  nodeWs.dmAdminReply = adminReply.node.body.message.id;
  rustWs.dmAdminReply = adminReply.rust.body.message.id;
  await call('dm typing admin', 'POST', (ws) => `/api/dms/${ws.dmAccept}/typing`, { who: 'admin' });
  await call('dm typing owner accepted', 'POST', (ws) => `/api/dms/${ws.dmAccept}/typing`);
  await call('dm typing outsider', 'POST', (ws) => `/api/dms/${ws.dmAccept}/typing`, { who: 'outsider' });
  await call('dm read owner', 'POST', (ws) => `/api/dms/${ws.dmAccept}/read`, { body: { at: Date.now() } });
  await call('dm read admin empty', 'POST', (ws) => `/api/dms/${ws.dmAccept}/read`, { who: 'admin', body: {} });
  await call('dm read unknown', 'POST', `/api/dms/${crypto.randomUUID()}/read`, { body: {} });
  await call('dm edit admin reply', 'PATCH', (ws) => `/api/dms/${ws.dmAccept}/messages/${ws.dmAdminReply}`, {
    who: 'admin',
    body: { content: '  Edited reply ' },
  });
  await call('dm edit other author', 'PATCH', (ws) => `/api/dms/${ws.dmAccept}/messages/${ws.dmAdminReply}`, {
    body: { content: 'Nope' },
  });
  await call('dm edit empty', 'PATCH', (ws) => `/api/dms/${ws.dmAccept}/messages/${ws.dmAdminReply}`, {
    who: 'admin',
    body: { content: '  ' },
  });
  await call('dm edit too long', 'PATCH', (ws) => `/api/dms/${ws.dmAccept}/messages/${ws.dmAdminReply}`, {
    who: 'admin',
    body: { content: 'a'.repeat(4001) },
  });
  await call('dm edit unknown message', 'PATCH', (ws) => `/api/dms/${ws.dmAccept}/messages/${crypto.randomUUID()}`, {
    who: 'admin',
    body: { content: 'Hi' },
  });
  await call('dm edit unknown dm', 'PATCH', `/api/dms/${crypto.randomUUID()}/messages/${crypto.randomUUID()}`, {
    body: { content: 'Hi' },
  });
  await call('dm delete other author', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/messages/${ws.dmAdminFirst}`);
  await call('dm delete unknown message', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/messages/${crypto.randomUUID()}`);
  await call('dm send empty', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, { body: { content: '  ' } });
  await call('dm send too long', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    body: { content: 'a'.repeat(4001) },
  });
  await call('dm send too many media', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    body: { content: 'files', mediaIds: [1, 2, 3, 4, 5, 6] },
  });
  await call('dm send bad media', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    body: { mediaId: 'nope' },
  });
  await call('dm send not own media', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    who: 'admin',
    nodeBody: { mediaId: nodeWs.ownerImg },
    rustBody: { mediaId: rustWs.ownerImg },
  });
  await call('dm send pdf as message kind', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    nodeBody: { mediaId: nodeWs.badUpload },
    rustBody: { mediaId: rustWs.badUpload },
  });
  await call('dm send bad gif', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    body: { gif: 'https://evil.test/x.gif' },
  });
  const dmFileMsg = await call('dm send file', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    nodeBody: { content: 'File here', mediaIds: [nodeWs.ownerFile, nodeWs.ownerImg] },
    rustBody: { content: 'File here', mediaIds: [rustWs.ownerFile, rustWs.ownerImg] },
  });
  markIds('<dm-file-msg>', dmFileMsg.node.body.message.id, dmFileMsg.rust.body.message.id);
  assert.equal(dmFileMsg.rust.body.message.attachments.length, 2, 'dm file attachments');
  const reqIdNode = crypto.randomUUID();
  const reqIdRust = crypto.randomUUID();
  const requestedDm = await call('dm send requested id', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    nodeBody: { content: 'Requested', id: reqIdNode },
    rustBody: { content: 'Requested', id: reqIdRust },
  });
  assert.equal(requestedDm.node.body.message.id, reqIdNode, 'Node keeps requested id');
  assert.equal(requestedDm.rust.body.message.id, reqIdRust, 'Rust keeps requested id');
  nodeWs.requestedDm = reqIdNode;
  rustWs.requestedDm = reqIdRust;
  nodeWs.known[reqIdNode] = '<dm-requested>';
  rustWs.known[reqIdRust] = '<dm-requested>';
  await call('dm send duplicate requested id', 'POST', (ws) => `/api/dms/${ws.dmAccept}/messages`, {
    nodeBody: { content: 'Requested again', id: reqIdNode },
    rustBody: { content: 'Requested again', id: reqIdRust },
  });
  const dmAll = await call('dm messages list all', 'GET', (ws) => `/api/dms/${ws.dmAccept}/messages`);
  for (const [side, ws] of [['Node', nodeWs], ['Rust', rustWs]]) {
    const body = dmAll[side === 'Node' ? 'node' : 'rust'].body;
    assert.equal(body.hasMore, false, `${side} all messages hasMore`);
    assert.ok(body.messages.length >= 3, `${side} all messages count`);
    ws.dmNewestAt = body.messages[body.messages.length - 1].createdAt;
  }
  await call('dm messages limit one', 'GET', (ws) => `/api/dms/${ws.dmAccept}/messages?limit=1`);
  await call('dm messages bad limit', 'GET', (ws) => `/api/dms/${ws.dmAccept}/messages?limit=abc`);
  await call('dm messages before newest', 'GET', (ws) => `/api/dms/${ws.dmAccept}/messages?before=${ws.dmNewestAt}`);
  await call('dm messages before zero', 'GET', (ws) => `/api/dms/${ws.dmAccept}/messages?before=0`);
  await call('dm messages outsider', 'GET', (ws) => `/api/dms/${ws.dmAccept}/messages`, { who: 'outsider' });

  /* friends turn a pending request into an accepted chat */
  const dmBot = await call('dm create owner bot pending', 'POST', '/api/dms', idsBody('bot'));
  markIds('<dm-bot>', dmBot.node.body.dm.id, dmBot.rust.body.dm.id);
  nodeWs.dmBot = dmBot.node.body.dm.id;
  rustWs.dmBot = dmBot.rust.body.dm.id;
  assert.equal(dmBot.rust.body.dm.requestState, 'pending', 'bot dm pending first');
  await call('dm bot first message', 'POST', (ws) => `/api/dms/${ws.dmBot}/messages`, {
    body: { content: 'Bot hello' },
  });
  await call('bot friend request from owner', 'POST', '/api/friends/request', {
    nodeBody: { username: nodeWs.bot.username },
    rustBody: { username: rustWs.bot.username },
  });
  await call('bot accepts owner', 'POST', '/api/friends/accept', {
    who: 'bot',
    nodeBody: { userId: nodeWs.owner.id },
    rustBody: { userId: rustWs.owner.id },
  });
  const dmBotOpen = await call('dm open accepts pending friend', 'POST', '/api/dms', idsBody('bot'));
  assert.equal(dmBotOpen.rust.body.dm.requestState, 'accepted', 'pending accepted after friend');

  /* groups */
  for (const ws of [nodeWs, rustWs]) {
    await ensureFriend(ws, ws.owner, ws.member);
    await ensureFriend(ws, ws.owner, ws.admin);
    await ensureFriend(ws, ws.owner, ws.bot);
    await ensureFriend(ws, ws.member, ws.admin);
    await ensureFriend(ws, ws.member, ws.bot);
  }
  await call('group create signed out', 'POST', '/api/dms/group', {
    signedOut: true,
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.admin.id] },
    rustBody: { userIds: [rustWs.member.id, rustWs.admin.id] },
  });
  const groupErrors = [
    ['group create missing ids', {}],
    ['group create string ids', { userIds: 'nope' }],
    ['group create one friend', { pick: ['member'] }],
    ['group create with self', { pick: ['owner', 'member'] }],
    ['group create long name', { pick: ['member', 'admin'], name: 'g'.repeat(101) }],
  ];
  for (const [label, body] of groupErrors) {
    const nodeBody = { ...body };
    const rustBody = { ...body };
    delete nodeBody.pick;
    delete rustBody.pick;
    if (body.pick) {
      nodeBody.userIds = body.pick.map((key) => nodeWs[key].id);
      rustBody.userIds = body.pick.map((key) => rustWs[key].id);
    }
    await call(label, 'POST', '/api/dms/group', { nodeBody, rustBody });
  }
  await call('group create too many', 'POST', '/api/dms/group', {
    nodeBody: { userIds: Array.from({ length: 10 }, () => crypto.randomUUID()) },
    rustBody: { userIds: Array.from({ length: 10 }, () => crypto.randomUUID()) },
  });
  await call('group create non-friend', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.outsider.id] },
    rustBody: { userIds: [rustWs.member.id, rustWs.outsider.id] },
  });
  await call('group create unknown user', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, crypto.randomUUID()] },
    rustBody: { userIds: [rustWs.member.id, crypto.randomUUID()] },
  });
  const group = await call('group create', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.admin.id], name: '  Game   night ' },
    rustBody: { userIds: [rustWs.member.id, rustWs.admin.id], name: '  Game   night ' },
  });
  markIds('<group>', group.node.body.dm.id, group.rust.body.dm.id);
  nodeWs.groupId = group.node.body.dm.id;
  rustWs.groupId = group.rust.body.dm.id;
  assert.equal(group.rust.body.dm.isGroup, true, 'group is group');
  assert.equal(group.rust.body.dm.name, 'Game night', 'group name');
  assert.equal(group.rust.body.dm.members.length, 3, 'group member count');
  assert.ok(!('requestedBy' in group.rust.body.dm) || group.rust.body.dm.requestedBy === null);
  await call('group list in dms', 'GET', '/api/dms');
  await call('group list member dms', 'GET', '/api/dms', { who: 'member' });
  await pause(10_200);
  const groupMsg = await call('group message owner', 'POST', (ws) => `/api/dms/${ws.groupId}/messages`, {
    body: { content: 'Hello group' },
  });
  markIds('<group-msg>', groupMsg.node.body.message.id, groupMsg.rust.body.message.id);
  await call('group message member', 'POST', (ws) => `/api/dms/${ws.groupId}/messages`, {
    who: 'member',
    body: { content: 'Hi all' },
  });
  await call('group message bot not member', 'POST', (ws) => `/api/dms/${ws.groupId}/messages`, {
    who: 'bot',
    body: { content: 'Let me in' },
  });
  await call('group typing member', 'POST', (ws) => `/api/dms/${ws.groupId}/typing`, { who: 'member' });
  await call('group rename member', 'PATCH', (ws) => `/api/dms/${ws.groupId}`, {
    who: 'member',
    body: { name: '  New   Name ' },
  });
  await call('group rename empty', 'PATCH', (ws) => `/api/dms/${ws.groupId}`, { body: { name: '  ' } });
  await call('group rename long', 'PATCH', (ws) => `/api/dms/${ws.groupId}`, { body: { name: 'n'.repeat(101) } });
  await call('group rename pair', 'PATCH', (ws) => `/api/dms/${ws.dmAccept}`, { body: { name: 'Nope' } });
  await call('group rename outsider', 'PATCH', (ws) => `/api/dms/${ws.groupId}`, {
    who: 'outsider',
    body: { name: 'Nope' },
  });
  await call('group rename unknown', 'PATCH', `/api/dms/${crypto.randomUUID()}`, { body: { name: 'Nope' } });
  await call('group add member', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, {
    ...idsBody('bot'),
  });
  await call('group add member duplicate', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, {
    ...idsBody('bot'),
  });
  await call('group add member self only', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, {
    ...idsBody('owner'),
  });
  await call('group add member no ids', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, { body: {} });
  await call('group add member unknown', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, {
    body: { userId: crypto.randomUUID() },
  });
  await call('group add member non-friend', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, {
    ...idsBody('outsider'),
  });
  await call('group add member outsider caller', 'POST', (ws) => `/api/dms/${ws.groupId}/members`, {
    who: 'outsider',
    ...idsBody('bot'),
  });
  await call('group messages after members', 'GET', (ws) => `/api/dms/${ws.groupId}/messages`);
  await call('group remove member outsider caller', 'DELETE', (ws) => `/api/dms/${ws.groupId}/members/${ws.bot.id}`, {
    who: 'outsider',
  });
  await call('group remove not member', 'DELETE', (ws) => `/api/dms/${ws.groupId}/members/${ws.outsider.id}`);
  await call('group remove on pair', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/members/${ws.member.id}`);
  await call('group remove member', 'DELETE', (ws) => `/api/dms/${ws.groupId}/members/${ws.member.id}`);
  await call('group leave self', 'DELETE', (ws) => `/api/dms/${ws.groupId}/members/${ws.owner.id}`);
  await call('group list owner after leave', 'GET', '/api/dms');
  await call('group remove to one left', 'DELETE', (ws) => `/api/dms/${ws.groupId}/members/${ws.bot.id}`, {
    who: 'admin',
  });
  await call('group list admin after group gone', 'GET', '/api/dms', { who: 'admin' });
  await call('group messages gone', 'GET', (ws) => `/api/dms/${ws.groupId}/messages`, { who: 'admin' });

  /* pair converted to a group keeps its history */
  for (const ws of [nodeWs, rustWs]) {
    ws.pairDm = crypto.randomUUID();
    ws.pairMsg = crypto.randomUUID();
    await client.query(
      'INSERT INTO dms (id, user_a, user_b, is_group, created_at) VALUES ($1, $2, $3, FALSE, $4)',
      [ws.pairDm, ws.admin.id, ws.member.id, Date.now() - 1000],
    );
    await client.query(
      'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3), ($1, $4, $5)',
      [ws.pairDm, ws.admin.id, 100, ws.member.id, 101],
    );
    await client.query(
      "INSERT INTO dm_messages (id, dm_id, author_id, content, created_at) VALUES ($1, $2, $3, 'Old pair message', $4)",
      [ws.pairMsg, ws.pairDm, ws.member.id, Date.now() - 900],
    );
  }
  markIds('<pair-dm>', nodeWs.pairDm, rustWs.pairDm);
  markIds('<pair-msg>', nodeWs.pairMsg, rustWs.pairMsg);
  await call('pair add member converts to group', 'POST', (ws) => `/api/dms/${ws.pairDm}/members`, {
    who: 'admin',
    ...idsBody('owner'),
  });
  await call('pair history kept', 'GET', (ws) => `/api/dms/${ws.pairDm}/messages`);
  await call('pair add duplicate', 'POST', (ws) => `/api/dms/${ws.pairDm}/members`, {
    who: 'admin',
    ...idsBody('owner'),
  });
  await call('pair decline call', 'POST', (ws) => `/api/dms/${ws.dmAccept}/decline-call`);
  await call('pair decline call unknown', 'POST', `/api/dms/${crypto.randomUUID()}/decline-call`);
  await call('pair decline call signed out', 'POST', (ws) => `/api/dms/${ws.dmAccept}/decline-call`, {
    signedOut: true,
  });

  /* blocking removes a member from their groups */
  const groupBlock = await call('group create for block', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.admin.id], name: 'Block group' },
    rustBody: { userIds: [rustWs.member.id, rustWs.admin.id], name: 'Block group' },
  });
  markIds('<group-block>', groupBlock.node.body.dm.id, groupBlock.rust.body.dm.id);
  nodeWs.groupBlock = groupBlock.node.body.dm.id;
  rustWs.groupBlock = groupBlock.rust.body.dm.id;
  await call('block admin in shared group', 'POST', (ws) => `/api/blocks/${ws.admin.id}`);
  await call('group list admin after block', 'GET', '/api/dms', { who: 'admin' });
  await call('group list owner after block', 'GET', '/api/dms');
  await call('group messages owner after block', 'GET', (ws) => `/api/dms/${ws.groupBlock}/messages`);
  await call('unblock admin again', 'DELETE', (ws) => `/api/blocks/${ws.admin.id}`);
  for (const ws of [nodeWs, rustWs]) {
    await ensureFriend(ws, ws.owner, ws.admin);
  }

  /* group invites, notification prefs and links */
  const inviteGroup = await call('group create for invites', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.admin.id], name: 'Invite group' },
    rustBody: { userIds: [rustWs.member.id, rustWs.admin.id], name: 'Invite group' },
  });
  markIds('<invite-group>', inviteGroup.node.body.dm.id, inviteGroup.rust.body.dm.id);
  nodeWs.inviteGroup = inviteGroup.node.body.dm.id;
  rustWs.inviteGroup = inviteGroup.rust.body.dm.id;
  const secondGroup = await call('group create second', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.admin.id], name: 'Second' },
    rustBody: { userIds: [rustWs.member.id, rustWs.admin.id], name: 'Second' },
  });
  markIds('<second-group>', secondGroup.node.body.dm.id, secondGroup.rust.body.dm.id);
  nodeWs.secondGroup = secondGroup.node.body.dm.id;
  rustWs.secondGroup = secondGroup.rust.body.dm.id;
  const linkGroup = await call('group create link group', 'POST', '/api/dms/group', {
    nodeBody: { userIds: [nodeWs.member.id, nodeWs.admin.id], name: 'Link group' },
    rustBody: { userIds: [rustWs.member.id, rustWs.admin.id], name: 'Link group' },
  });
  markIds('<link-group>', linkGroup.node.body.dm.id, linkGroup.rust.body.dm.id);
  nodeWs.linkGroup = linkGroup.node.body.dm.id;
  rustWs.linkGroup = linkGroup.rust.body.dm.id;
  await call('group notify signed out', 'GET', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    signedOut: true,
  });
  await call('group notify default', 'GET', (ws) => `/api/dms/${ws.inviteGroup}/notify`);
  await call('group notify pair not found', 'GET', (ws) => `/api/dms/${ws.dmAccept}/notify`);
  await call('group notify pair put', 'PUT', (ws) => `/api/dms/${ws.dmAccept}/notify`, {
    body: { level: 'all' },
  });
  await call('group notify member put', 'PUT', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    who: 'member',
    body: { level: 'mentions', sound: false },
  });
  await call('group notify member get', 'GET', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    who: 'member',
  });
  await call('group notify bad level', 'PUT', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    body: { level: 'bogus' },
  });
  await call('group notify mentions default sound', 'PUT', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    body: { level: 'mentions' },
  });
  await call('group notify none', 'PUT', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    body: { level: 'none', sound: 'no' },
  });
  await call('group notify outsider', 'PUT', (ws) => `/api/dms/${ws.inviteGroup}/notify`, {
    who: 'outsider',
    body: { level: 'all' },
  });
  await call('invites list signed out', 'GET', '/api/dm-invites', { signedOut: true });
  await call('invites list empty', 'GET', '/api/dm-invites', { who: 'bot' });
  await call('invite create signed out', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    signedOut: true,
    ...idsBody('bot'),
  });
  await call('invite create missing user', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    body: {},
  });
  await call('invite create bad user', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    body: { userId: 'nope' },
  });
  await call('invite create self', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    ...idsBody('owner'),
  });
  await call('invite create unknown user', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    body: { userId: crypto.randomUUID() },
  });
  await call('invite create existing member', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    ...idsBody('member'),
  });
  await call('invite create non-friend', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    ...idsBody('outsider'),
  });
  await call('invite create on pair', 'POST', (ws) => `/api/dms/${ws.dmAccept}/invites`, {
    ...idsBody('bot'),
  });
  await call('invite create outsider caller', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    who: 'outsider',
    ...idsBody('bot'),
  });
  const invite = await call('invite create', 'POST', (ws) => `/api/dms/${ws.inviteGroup}/invites`, {
    ...idsBody('bot'),
  });
  nodeWs.inviteId = invite.node.body.inviteId;
  rustWs.inviteId = invite.rust.body.inviteId;
  markIds('<dm-invite>', nodeWs.inviteId, rustWs.inviteId);
  assert.equal(invite.rust.body.invite.dmId, rustWs.inviteGroup, 'invite dm id');
  await call('invites list bot', 'GET', '/api/dm-invites', { who: 'bot' });
  await call('invites list member none', 'GET', '/api/dm-invites', { who: 'member' });
  await call('invite accept wrong user', 'POST', (ws) => `/api/dm-invites/${ws.inviteId}/accept`, {
    who: 'member',
  });
  await call('invite accept owner', 'POST', (ws) => `/api/dm-invites/${ws.inviteId}/accept`);
  await call('invite accept outsider', 'POST', (ws) => `/api/dm-invites/${ws.inviteId}/accept`, {
    who: 'outsider',
  });
  await call('invite accept', 'POST', (ws) => `/api/dm-invites/${ws.inviteId}/accept`, {
    who: 'bot',
  });
  await call('invite accept again', 'POST', (ws) => `/api/dm-invites/${ws.inviteId}/accept`, {
    who: 'bot',
  });
  await call('group messages after invite', 'GET', (ws) => `/api/dms/${ws.inviteGroup}/messages`, {
    who: 'bot',
  });
  await call('invite create as member to bot member', 'POST', (ws) => `/api/dms/${ws.secondGroup}/invites`, {
    who: 'member',
    ...idsBody('bot'),
  });
  const secondInvite = await call('invite second create', 'POST', (ws) => `/api/dms/${ws.secondGroup}/invites`, {
    ...idsBody('bot'),
  });
  markIds('<dm-invite-2>', secondInvite.node.body.inviteId, secondInvite.rust.body.inviteId);
  nodeWs.secondInvite = secondInvite.node.body.inviteId;
  rustWs.secondInvite = secondInvite.rust.body.inviteId;
  await call('invite decline', 'POST', (ws) => `/api/dm-invites/${ws.secondInvite}/decline`, {
    who: 'bot',
  });
  await call('invite decline again', 'POST', (ws) => `/api/dm-invites/${ws.secondInvite}/decline`, {
    who: 'bot',
  });
  await call('invite decline wrong user', 'POST', (ws) => `/api/dm-invites/${ws.inviteId}/decline`, {
    who: 'member',
  });
  await call('invite link signed out', 'GET', (ws) => `/api/dms/${ws.linkGroup}/invite-link`, {
    signedOut: true,
  });
  await call('invite link no link', 'GET', (ws) => `/api/dms/${ws.linkGroup}/invite-link`);
  await call('invite link on pair', 'GET', (ws) => `/api/dms/${ws.dmAccept}/invite-link`);
  await call('invite link outsider', 'GET', (ws) => `/api/dms/${ws.linkGroup}/invite-link`, {
    who: 'outsider',
  });
  const linkCreated = await call('invite link create', 'POST', (ws) => `/api/dms/${ws.linkGroup}/invite-link`);
  nodeWs.linkCode = linkCreated.node.body.link.code;
  rustWs.linkCode = linkCreated.rust.body.link.code;
  assert.match(rustWs.linkCode, /^[A-Za-z0-9_-]{12}$/, 'Rust link code shape');
  await call('invite link get', 'GET', (ws) => `/api/dms/${ws.linkGroup}/invite-link`);
  await call('invite link outsider create', 'POST', (ws) => `/api/dms/${ws.linkGroup}/invite-link`, {
    who: 'outsider',
  });
  await call('invite link join bad code', 'POST', '/api/dm-invite-links/not-a-real-code/join', {
    who: 'bot',
  });
  await call('invite link join owner already in', 'POST', (ws) => `/api/dm-invite-links/${ws.linkCode}/join`);
  await call('invite link join bot', 'POST', (ws) => `/api/dm-invite-links/${ws.linkCode}/join`, {
    who: 'bot',
  });
  await call('invite link join bot again', 'POST', (ws) => `/api/dm-invite-links/${ws.linkCode}/join`, {
    who: 'bot',
  });
  await call('invite link revoke outsider', 'DELETE', (ws) => `/api/dms/${ws.linkGroup}/invite-link`, {
    who: 'outsider',
  });
  await call('invite link revoke', 'DELETE', (ws) => `/api/dms/${ws.linkGroup}/invite-link`);
  await call('invite link after revoke', 'GET', (ws) => `/api/dms/${ws.linkGroup}/invite-link`);
  await call('invite link join revoked', 'POST', (ws) => `/api/dm-invite-links/${ws.linkCode}/join`, {
    who: 'member',
  });
  await call('invite link create by member', 'POST', (ws) => `/api/dms/${ws.linkGroup}/invite-link`, {
    who: 'member',
  });
  await call('invite link revoke member link', 'DELETE', (ws) => `/api/dms/${ws.linkGroup}/invite-link`);

  /* missed calls */
  await call('missed list signed out', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    signedOut: true,
  });
  const missedEmpty = await call('missed list empty', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`);
  assert.deepEqual(missedEmpty.rust.body, { missed: [] }, 'missed empty');
  await call('missed list outsider', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    who: 'outsider',
  });
  const callerBody = (key) => ({
    nodeBody: { callerId: nodeWs[key].id },
    rustBody: { callerId: rustWs[key].id },
  });
  await call('missed add signed out', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    signedOut: true,
    ...callerBody('admin'),
  });
  await call('missed add missing caller', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    body: {},
  });
  await call('missed add unknown caller', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    body: { callerId: crypto.randomUUID() },
  });
  await call('missed add self', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    ...callerBody('owner'),
  });
  await call('missed add outsider caller', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    ...callerBody('outsider'),
  });
  const missedOne = await call('missed add', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    ...callerBody('admin'),
  });
  markIds('<dm-missed-1>', missedOne.node.body.missed.id, missedOne.rust.body.missed.id);
  nodeWs.missedOne = missedOne.node.body.missed.id;
  rustWs.missedOne = missedOne.rust.body.missed.id;
  await pause(20);
  const missedTwo = await call('missed add second', 'POST', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    ...callerBody('admin'),
  });
  markIds('<dm-missed-2>', missedTwo.node.body.missed.id, missedTwo.rust.body.missed.id);
  nodeWs.missedTwo = missedTwo.node.body.missed.id;
  rustWs.missedTwo = missedTwo.rust.body.missed.id;
  await call('missed list two', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`);
  await call('missed admin cannot see owner missed', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`, {
    who: 'admin',
  });
  await call('missed delete', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/missed/${ws.missedTwo}`);
  await call('missed delete again', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/missed/${ws.missedTwo}`);
  await call('missed list one', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`);
  await call('missed delete unknown', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/missed/${crypto.randomUUID()}`);
  await call('missed delete as admin', 'DELETE', (ws) => `/api/dms/${ws.dmAccept}/missed/${ws.missedOne}`, {
    who: 'admin',
  });
  await call('missed list empty again', 'GET', (ws) => `/api/dms/${ws.dmAccept}/missed`);
  console.log('ok  friends, blocks, direct messages, groups, invites and missed calls: Node and Rust match');
}

const scenarios = [
  { label: 'default config', env: { COVE_PERM_CACHE_MS: '0' } },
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
    env: {
      SITE_ORIGIN: 'chat.example.test',
      COVE_EMAIL_DEBUG: '1',
      COVE_PERM_CACHE_MS: '0',
    },
  },
  { label: 'rate limit', env: { COVE_RATE_LIMIT: 'on' } },
  { label: 'r2 storage', env: r2TestEnv },
  { label: 'push rtc', env: rtcTestEnv },
  { label: 'push public only', env: { VAPID_PUBLIC_KEY: vapidPublicKey } },
  { label: 'rtc static', env: rtcStaticEnv },
  {
    label: 'new services config',
    env: {
      COVE_PERM_CACHE_MS: '0',
      STRIPE_SECRET_KEY: 'sk_test_parity',
      STRIPE_WEBHOOK_SECRET: 'whsec_parity',
      SFU_URL: 'https://sfu.example.test/',
      SFU_API_KEY: 'parity-key',
      SFU_API_SECRET: 'parity-secret-1234567890',
    },
  },
];
let client = null;
let activeServers = [];
let failed = false;
const cleanupUsernames = [];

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
    nodePortGlobal = nodePort;
    rustPortGlobal = rustPort;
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
        await compare('names policy', nodePort, rustPort, '/api/names/policy', headers);
        await compareRegisterParity(nodePort, rustPort, cleanupUsernames);
        await comparePushAndRtcDefault(nodePort, rustPort, { headers });
        await compareDraftsScheduledFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareGuildFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareChannelFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareInviteFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareMemberFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareMessageFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareExtraMessageFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareNotificationFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareStageFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareAssetAutoModFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareDmFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareRemainingFlows(nodePort, rustPort, cleanupUsernames, stamp);
      }
      if (scenario.label === 'scheme-less origin') {
        await compareEmailFlows(nodePort, rustPort, cleanupUsernames);
        await compareRecoveryFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareSettingsFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareProfileFlows(nodePort, rustPort, cleanupUsernames, stamp);
        await compareMediaFlows(nodePort, rustPort, cleanupUsernames, stamp);
      }
      if (scenario.label === 'rate limit') {
        await compareMiddlewareFlows(nodePort, rustPort, {
          cookie: `cove_session=${token}`,
          userId,
        });
      }
      if (scenario.label === 'r2 storage') {
        await compareR2Flows(nodePort, rustPort);
      }
      if (scenario.label === 'push rtc') {
        await comparePushAndRtcCloudflare(nodePort, rustPort, cleanupUsernames, stamp);
      }
      if (scenario.label === 'push public only') {
        const key = await bothJson('push key public only', '/api/push/key');
        assert.deepEqual(key.node.body, { enabled: false, publicKey: null });
      }
      if (scenario.label === 'rtc static') {
        await compareRtcStatic(nodePort, rustPort, headers);
      }
      if (scenario.label === 'new services config') {
        await compareConfiguredNewFlows(nodePort, rustPort, cleanupUsernames, stamp);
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
  s3Server.close();
  rtcServer.close();
  if (client) {
    await client
      .query('DELETE FROM users WHERE id = $1 OR id = $2 OR id = $3', [
        userId,
        loginId,
        twoFactorId,
      ])
      .catch(() => undefined);
    if (cleanupUsernames.length > 0) {
      await client
        .query('DELETE FROM users WHERE username = ANY($1::text[])', [cleanupUsernames])
        .catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}
process.exit(failed ? 1 : 0);
