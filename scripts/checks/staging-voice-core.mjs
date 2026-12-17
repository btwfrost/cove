// Core of the staging voice check. The production CLI fixes the Fly app and
// public host; tests call this directly with local fixture settings.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { freePort } from './free-port.mjs';

export const STAGING_APP = 'cove-staging-voice';
export const STAGING_PUBLIC = 'https://cove-staging-voice.fly.dev';
export const STAGING_REMOTE_PORT = 8787;
export const STAGING_SECRET_NAMES = [
  'STAGING_COOKIE_A',
  'STAGING_COOKIE_B',
  'STAGING_VOICE_CHANNEL',
  'STAGING_BUS_SECRET',
];

export function parseRemotePort(raw) {
  const value = Number(raw ?? String(STAGING_REMOTE_PORT));
  if (!Number.isInteger(value) || value <= 0 || value >= 65536) {
    throw new Error('STAGING_APP_PORT must be a valid TCP port.');
  }
  return value;
}

function sessionCookie(env, name) {
  const value = String(env[name] ?? '').trim();
  return value.includes('=') ? value : `cove_session=${value}`;
}

export function readStagingCredentials(env = process.env) {
  if (
    env.STAGING_CONFIRM !== STAGING_APP ||
    STAGING_SECRET_NAMES.some((name) => !String(env[name] ?? '').trim())
  ) {
    throw new Error(
      'Set STAGING_CONFIRM=cove-staging-voice and all STAGING_COOKIE_A, STAGING_COOKIE_B, STAGING_VOICE_CHANNEL, STAGING_BUS_SECRET values.',
    );
  }
  const secret = String(env.STAGING_BUS_SECRET).trim();
  const channel = String(env.STAGING_VOICE_CHANNEL).trim();
  const cookies = [sessionCookie(env, 'STAGING_COOKIE_A'), sessionCookie(env, 'STAGING_COOKIE_B')];
  if (secret.length < 16 || cookies[0] === cookies[1] || !/^[0-9a-f-]{36}$/i.test(channel)) {
    throw new Error('Staging needs a valid bus secret, two distinct session cookies and a voice channel UUID.');
  }
  return { secret, channel, cookies };
}

export function selectMachineIds(machines, app = STAGING_APP) {
  const started = Array.isArray(machines)
    ? machines.filter((machine) => machine?.state === 'started')
    : [];
  return [...new Set(started
    .filter((machine) => machine.image_ref?.repository === app)
    .map((machine) => machine.id)
    .filter((id) => /^[a-f0-9]{10,20}$/.test(id)))];
}

export function proxyArguments({ localPort, remotePort = STAGING_REMOTE_PORT, id, app = STAGING_APP }) {
  return ['proxy', `${localPort}:${remotePort}`, `${id}.vm.${app}.internal`, '-a', app];
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(base, pathname, options = {}) {
  return fetch(`${base}${pathname}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
    ...options,
  });
}

async function waitForPrivate(peer, secret, attempts = 60, delayMs = 500) {
  for (let i = 0; i < attempts; i += 1) {
    if (peer.child.exitCode !== null) break;
    try {
      const response = await request(peer.base, '/internal/health', { headers: { 'x-cove-bus': secret } });
      if (response.ok) return;
      if (response.status === 404) throw new Error('The staging bus secret or peer setup is invalid.');
    } catch (error) {
      if (error.message.includes('bus secret')) throw error;
    }
    await wait(delayMs);
  }
  throw new Error('A staging private tunnel did not become ready.');
}

function connect(base, cookieValue, publicOrigin) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws', {
    headers: { Origin: publicOrigin, cookie: cookieValue },
    handshakeTimeout: 10_000,
  });
  const events = [];
  socket.on('error', () => {});
  socket.on('message', (raw) => {
    try {
      events.push(JSON.parse(String(raw)));
    } catch {
      /* ignore */
    }
  });
  return { socket, events };
}

async function event(peer, match, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (true) {
    const found = peer.events.findIndex(match);
    if (found !== -1) return peer.events.splice(found, 1)[0];
    if (peer.socket.readyState === WebSocket.CLOSED) throw new Error(`${label}: socket closed`);
    const left = end - Date.now();
    if (left <= 0) break;
    await wait(Math.min(100, left));
  }
  throw new Error(`${label}: timed out`);
}

async function voiceList(base, secret) {
  const response = await request(base, '/internal/voice', { headers: { 'x-cove-bus': secret } });
  if (!response.ok) throw new Error('The private voice endpoint refused the staging bus secret.');
  return (await response.json()).members ?? [];
}

export async function runStagingVoice({
  app = STAGING_APP,
  publicBase = STAGING_PUBLIC,
  remotePort = STAGING_REMOTE_PORT,
  fly = 'flyctl',
  flyPrefix = [],
  env = process.env,
  credentials,
  tunnelReadyAttempts = 60,
  tunnelReadyDelayMs = 500,
  eventTimeoutMs = 15000,
  log = (line) => console.log(line),
} = {}) {
  const { secret, channel, cookies } = credentials ?? readStagingCredentials(env);
  const list = spawnSync(fly, [...flyPrefix, 'machines', 'list', '-a', app, '--json'], {
    encoding: 'utf8',
    env,
  });
  if (list.status !== 0) {
    throw new Error('Cannot list cove-staging-voice machines. Check Fly access and staging setup.');
  }
  let machines;
  try {
    machines = JSON.parse(list.stdout);
  } catch {
    throw new Error('Cannot read the staging machine list.');
  }
  const ids = selectMachineIds(machines, app);
  if (ids.length < 2) {
    throw new Error('Start at least two cove-staging-voice machines before this check.');
  }

  async function tunnel(id) {
    const port = await freePort();
    const child = spawn(fly, [...flyPrefix, ...proxyArguments({ localPort: port, remotePort, id, app })], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env,
    });
    child.stderr.resume();
    child.on('error', () => {});
    return { child, base: `http://127.0.0.1:${port}` };
  }

  const tunnels = [];
  const sockets = [];
  try {
    // The production CLI fixes the URL and app. Public access to internal
    // routes must be refused, even with the staging bus secret.
    for (const headers of [{}, { 'x-cove-bus': secret }]) {
      const response = await request(publicBase, '/internal/health', { headers });
      assert.equal(response.status, 404, 'public internal routes must be hidden');
    }
    log('ok   public internal routes are hidden');
    for (const id of ids.slice(0, 2)) tunnels.push(await tunnel(id));
    await Promise.all(tunnels.map((peer) => waitForPrivate(peer, secret, tunnelReadyAttempts, tunnelReadyDelayMs)));
    log('ok   two distinct Fly machines answer through private tunnels');

    const users = [];
    for (let i = 0; i < 2; i += 1) {
      const base = tunnels[i].base;
      const denied = await request(base, '/internal/health');
      assert.equal(denied.status, 404, 'the private route needs the bus secret');
      const me = await request(base, '/api/me', { headers: { cookie: cookies[i] } });
      assert.equal(me.status, 200, 'a staging test session must be active');
      const user = (await me.json()).user;
      assert.ok(/^staging_voice_[a-z0-9_]+$/.test(user.username), 'use only dedicated staging_voice_ accounts');
      users.push(user.id);
      const boot = await request(base, '/api/bootstrap', { headers: { cookie: cookies[i] } });
      assert.equal(boot.status, 200, 'staging bootstrap must answer');
      const guilds = (await boot.json()).guilds ?? [];
      assert.ok(
        guilds.some(
          (guild) =>
            /^staging voice/i.test(guild.name) &&
            (guild.channels ?? []).some((item) => item.id === channel && item.type === 'voice'),
        ),
        'use a voice channel inside a dedicated Staging Voice server',
      );
      const admin = await request(base, '/api/admin/audit', { headers: { cookie: cookies[i] } });
      assert.equal(admin.status, 403, 'staging test accounts must not be operators');
    }
    assert.notEqual(users[0], users[1], 'use two different staging accounts');
    log('ok   private routes need the secret and test accounts cannot read the operator audit');
    const original = await Promise.all(tunnels.map((peer) => voiceList(peer.base, secret)));
    if (original.some((entries) => entries.some((entry) => entry.channelId === channel || users.includes(entry.userId)))) {
      throw new Error('The staging test channel or account is already in voice; stop its call before running this check.');
    }
    sockets.push(connect(tunnels[0].base, cookies[0], publicBase), connect(tunnels[1].base, cookies[1], publicBase));
    await Promise.all(sockets.map((peer) => event(peer, (msg) => msg.type === 'ready', 'ready', eventTimeoutMs)));
    sockets[0].socket.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
    await event(sockets[0], (msg) => msg.type === 'voice:joined' && msg.channelId === channel, 'first join', eventTimeoutMs);
    sockets[1].socket.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
    const joined = await event(sockets[1], (msg) => msg.type === 'voice:joined' && msg.channelId === channel, 'second join', eventTimeoutMs);
    assert.ok(joined.peers.includes(users[0]), 'second machine must see the first voice seat');
    await event(
      sockets[0],
      (msg) => msg.type === 'voice:join' && msg.userId === users[1] && msg.channelId === channel,
      'cross-machine join',
      eventTimeoutMs,
    );
    const seats = await Promise.all(tunnels.map((peer) => voiceList(peer.base, secret)));
    assert.ok(seats[0].some((entry) => entry.channelId === channel && entry.userId === users[0]));
    assert.ok(seats[1].some((entry) => entry.channelId === channel && entry.userId === users[1]));
    const marker = randomUUID();
    sockets[0].socket.send(JSON.stringify({ type: 'rtc', to: users[1], channelId: channel, data: { kind: 'staging-check', marker } }));
    await event(sockets[1], (msg) => msg.type === 'rtc' && msg.from === users[0] && msg.data?.marker === marker, 'cross-machine call data', eventTimeoutMs);
    sockets[1].socket.send(JSON.stringify({ type: 'voice:leave', channelId: channel }));
    await event(sockets[0], (msg) => msg.type === 'voice:leave' && msg.userId === users[1] && msg.channelId === channel, 'cross-machine leave', eventTimeoutMs);
    await event(sockets[1], (msg) => msg.type === 'voice:leave' && msg.userId === users[1] && msg.channelId === channel, 'own leave', eventTimeoutMs);
    sockets[0].socket.send(JSON.stringify({ type: 'voice:leave', channelId: channel }));
    await event(sockets[0], (msg) => msg.type === 'voice:leave' && msg.userId === users[0] && msg.channelId === channel, 'first own leave', eventTimeoutMs);
    const cleared = await Promise.all(tunnels.map((peer) => voiceList(peer.base, secret)));
    assert.ok(cleared.every((entries) => !entries.some((entry) => users.includes(entry.userId))), 'test seats must clear on both machines');
    log('ok   voice join, call data and leave cross the two machines');
  } finally {
    for (const peer of sockets) {
      if (peer.socket.readyState === WebSocket.OPEN) {
        try { peer.socket.send(JSON.stringify({ type: 'voice:leave', channelId: channel })); } catch { /* closing */ }
        peer.socket.close();
      } else if (peer.socket.readyState !== WebSocket.CLOSED) peer.socket.terminate();
    }
    await wait(500);
    for (const peer of tunnels) peer.child.kill();
  }
}
