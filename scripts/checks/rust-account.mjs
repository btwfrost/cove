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

function rawRequest(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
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
  await both(
    'settings 2FA disable',
    postJson(nodePort, '/api/2fa/disable', { password, code: codeFor(nodeSetup.body.secret) }, { cookie: nodeTwofa.cookie }),
    postJson(rustPort, '/api/2fa/disable', { password, code: codeFor(rustSetup.body.secret) }, { cookie: rustTwofa.cookie }),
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
  });
  assert.equal(blockedFetch.node.status, 403);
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
  console.log('ok  middleware status route skips rate limits');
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
    const id = `rust-gf-${label}-${kind}-${stamp}-${tag}-${suffix}`;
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
