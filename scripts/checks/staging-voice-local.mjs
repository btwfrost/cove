// End-to-end fixture for staging-voice.mjs: local HTTP and WebSocket servers
// stand in for two Fly machines, with a fake flyctl proxy and machine list.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'staging-voice.mjs');
const fakeFly = path.join(here, 'staging-voice-fake-fly.mjs');
const CHANNEL = '22222222-2222-2222-2222-222222222222';
const SECRET = 'local-staging-bus-secret';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isAuthed(req, cookie) {
  return String(req.headers.cookie ?? '').split(/;\s*/).includes(`cove_session=${cookie}`);
}

async function startPublic() {
  const server = http.createServer((_req, res) => json(res, 404, { error: 'hidden' }));
  return { server, wss: null, port: await listen(server) };
}

async function startMachine({ bus, user, cookie }) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/internal/health') {
      if (req.headers['x-cove-bus'] === SECRET) json(res, 200, { ok: true });
      else json(res, 404, { error: 'hidden' });
      return;
    }
    if (pathname === '/internal/voice') {
      if (req.headers['x-cove-bus'] !== SECRET) {
        json(res, 404, { error: 'hidden' });
        return;
      }
      json(res, 200, { members: bus.members.filter((entry) => entry.channelId === CHANNEL) });
      return;
    }
    if (!isAuthed(req, cookie)) {
      json(res, 401, { error: 'auth' });
      return;
    }
    if (pathname === '/api/me') {
      json(res, 200, { user: { id: user.id, username: user.username } });
      return;
    }
    if (pathname === '/api/bootstrap') {
      json(res, 200, {
        guilds: [{ name: 'Staging Voice Local', channels: [{ id: CHANNEL, type: 'voice' }] }],
      });
      return;
    }
    if (pathname === '/api/admin/audit') {
      json(res, 403, { error: 'forbidden' });
      return;
    }
    json(res, 404, { error: 'not found' });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    if (!req.url?.startsWith('/ws') || !isAuthed(req, cookie)) {
      socket.close(4401, 'auth');
      return;
    }
    bus.sockets.set(user.id, socket);
    socket.send(JSON.stringify({ type: 'ready' }));
    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.type === 'voice:join' && message.channelId === CHANNEL) {
        const peers = bus.members
          .filter((entry) => entry.channelId === CHANNEL && entry.userId !== user.id)
          .map((entry) => entry.userId);
        bus.members = bus.members.filter(
          (entry) => !(entry.channelId === CHANNEL && entry.userId === user.id),
        );
        bus.members.push({ channelId: CHANNEL, userId: user.id });
        socket.send(JSON.stringify({ type: 'voice:joined', channelId: CHANNEL, peers }));
        for (const [id, peer] of bus.sockets) {
          if (id !== user.id && peer.readyState === 1) {
            peer.send(JSON.stringify({ type: 'voice:join', userId: user.id, channelId: CHANNEL }));
          }
        }
      } else if (message.type === 'rtc' && message.channelId === CHANNEL) {
        const target = bus.sockets.get(message.to);
        if (target?.readyState === 1) {
          target.send(JSON.stringify({
            type: 'rtc',
            from: user.id,
            channelId: CHANNEL,
            data: message.data,
          }));
        }
      } else if (message.type === 'voice:leave' && message.channelId === CHANNEL) {
        bus.members = bus.members.filter(
          (entry) => !(entry.channelId === CHANNEL && entry.userId === user.id),
        );
        socket.send(JSON.stringify({ type: 'voice:leave', userId: user.id, channelId: CHANNEL }));
        for (const [id, peer] of bus.sockets) {
          if (id !== user.id && peer.readyState === 1) {
            peer.send(JSON.stringify({ type: 'voice:leave', userId: user.id, channelId: CHANNEL }));
          }
        }
      }
    });
    socket.on('close', () => {
      if (bus.sockets.get(user.id) === socket) bus.sockets.delete(user.id);
      bus.members = bus.members.filter(
        (entry) => !(entry.channelId === CHANNEL && entry.userId === user.id),
      );
    });
  });
  return { server, wss, port: await listen(server) };
}

async function closeServer({ server, wss }) {
  for (const client of wss?.clients ?? []) client.terminate();
  if (wss) await new Promise((resolve) => wss.close(() => resolve()));
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

function runStaging(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`staging voice fixture timed out\n${stdout}\n${stderr}`));
    }, 45_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function withFixture(overrides = {}) {
  const bus = { members: [], sockets: new Map() };
  const publicServer = await startPublic();
  const machineA = await startMachine({
    bus,
    user: { id: 'user-a', username: 'staging_voice_a' },
    cookie: 'cookie-a',
  });
  const machineB = await startMachine({
    bus,
    user: { id: 'user-b', username: 'staging_voice_b' },
    cookie: 'cookie-b',
  });
  try {
    const env = { ...process.env };
    for (const name of [
      'STAGING_APP_PORT',
      'STAGING_DRY_RUN',
      'STAGING_TEST_PORTS',
      'STAGING_TEST_EXPECT_REMOTE',
      'STAGING_TEST_PUBLIC_URL',
      'FLYCTL_NODE_SCRIPT',
      'FLYCTL_PATH',
    ]) delete env[name];
    Object.assign(env, {
      STAGING_CONFIRM: 'cove-staging-voice',
      STAGING_COOKIE_A: 'cookie-a',
      STAGING_COOKIE_B: 'cookie-b',
      STAGING_VOICE_CHANNEL: CHANNEL,
      STAGING_BUS_SECRET: SECRET,
      STAGING_TEST_MODE: '1',
      STAGING_TEST_PUBLIC_URL: `http://127.0.0.1:${publicServer.port}`,
      FLYCTL_PATH: process.execPath,
      FLYCTL_NODE_SCRIPT: fakeFly,
      STAGING_TEST_PORTS: JSON.stringify({ aaaaaaaaaa: machineA.port, bbbbbbbbbb: machineB.port }),
      STAGING_TEST_EXPECT_REMOTE: '8787',
      ...overrides,
    });
    const result = await runStaging(env);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /ok   public internal routes are hidden/);
    assert.match(result.stdout, /ok   two distinct Fly machines answer through private tunnels/);
    assert.match(result.stdout, /ok   voice join, call data and leave cross the two machines/);
  } finally {
    await closeServer(publicServer);
    await closeServer(machineA);
    await closeServer(machineB);
  }
}

test('staging voice flow runs end to end through local tunnels and sockets', async () => {
  await withFixture();
});

test('staging voice flow uses STAGING_APP_PORT for the remote tunnel port', async () => {
  await withFixture({ STAGING_APP_PORT: '9000', STAGING_TEST_EXPECT_REMOTE: '9000' });
});
