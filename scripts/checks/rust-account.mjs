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
    env: {
      SITE_ORIGIN: 'chat.example.test',
      COVE_EMAIL_DEBUG: '1',
      COVE_PERM_CACHE_MS: '0',
    },
  },
  { label: 'rate limit', env: { COVE_RATE_LIMIT: 'on' } },
  { label: 'r2 storage', env: r2TestEnv },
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
