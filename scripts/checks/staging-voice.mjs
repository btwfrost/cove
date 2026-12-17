// Check voice events on two existing Fly staging machines. This script never
// creates accounts, guilds, machines or deployments. The only state it changes
// is the temporary voice membership of the two dedicated test accounts.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { freePort } from './free-port.mjs';

const APP = 'cove-staging-voice';
const TEST_MODE = process.env.STAGING_TEST_MODE === '1';
function publicOrigin() {
  if (!TEST_MODE) return 'https://cove-staging-voice.fly.dev';
  let url = null;
  try {
    url = new URL(String(process.env.STAGING_TEST_PUBLIC_URL ?? ''));
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.pathname !== '/' || url.search || url.hash) {
    console.error('STAGING_TEST_PUBLIC_URL must be a plain loopback http origin in test mode.');
    process.exit(1);
  }
  return url.origin;
}
const PUBLIC = publicOrigin();
// The Fly app listens on 8787. Each local tunnel end uses a free port.
const APP_PORT = (() => {
  const value = Number(process.env.STAGING_APP_PORT ?? '8787');
  if (!Number.isInteger(value) || value <= 0 || value >= 65536) {
    console.error('STAGING_APP_PORT must be a valid TCP port.');
    process.exit(1);
  }
  return value;
})();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secrets = ['STAGING_COOKIE_A', 'STAGING_COOKIE_B', 'STAGING_VOICE_CHANNEL', 'STAGING_BUS_SECRET'];
if (process.env.STAGING_CONFIRM !== APP || secrets.some((name) => !String(process.env[name] ?? '').trim())) {
  console.error('Set STAGING_CONFIRM=cove-staging-voice and all STAGING_COOKIE_A, STAGING_COOKIE_B, STAGING_VOICE_CHANNEL, STAGING_BUS_SECRET values.');
  process.exit(1);
}
const secret = process.env.STAGING_BUS_SECRET.trim();
const channel = process.env.STAGING_VOICE_CHANNEL.trim();
const cookie = (name) => {
  const value = process.env[name].trim();
  return value.includes('=') ? value : `cove_session=${value}`;
};
const cookies = [cookie('STAGING_COOKIE_A'), cookie('STAGING_COOKIE_B')];
if (secret.length < 16 || cookies[0] === cookies[1] || !/^[0-9a-f-]{36}$/i.test(channel)) {
  console.error('Staging needs a valid bus secret, two distinct session cookies and a voice channel UUID.');
  process.exit(1);
}
function proxyArguments(localPort, id) {
  return ['proxy', `${localPort}:${APP_PORT}`, `${id}.vm.${APP}.internal`, '-a', APP];
}
if (process.env.STAGING_DRY_RUN === '1') {
  console.log(JSON.stringify({
    app: APP,
    remotePort: APP_PORT,
    proxy: proxyArguments('local-free-port', '0123456789a'),
  }));
  process.exit(0);
}
const fly = process.env.FLYCTL_PATH || 'flyctl';
const flyPrefix = TEST_MODE && process.env.FLYCTL_NODE_SCRIPT ? [process.env.FLYCTL_NODE_SCRIPT] : [];
const list = spawnSync(fly, [...flyPrefix, 'machines', 'list', '-a', APP, '--json'], { encoding: 'utf8' });
if (list.status !== 0) {
  console.error('Cannot list cove-staging-voice machines. Check Fly access and staging setup.');
  process.exit(1);
}
let machines;
try { machines = JSON.parse(list.stdout).filter((machine) => machine.state === 'started'); }
catch { throw new Error('Cannot read the staging machine list.'); }
const ids = [...new Set(machines
  .filter((machine) => machine.image_ref?.repository === APP)
  .map((machine) => machine.id)
  .filter((id) => /^[a-f0-9]{10,20}$/.test(id)))];
if (ids.length < 2) {
  console.error('Start at least two cove-staging-voice machines before this check.');
  process.exit(1);
}

async function request(base, pathname, options = {}) {
  return fetch(`${base}${pathname}`, { redirect: 'manual', signal: AbortSignal.timeout(6000), ...options });
}
async function tunnel(id) {
  const port = await freePort();
  const child = spawn(fly, [...flyPrefix, ...proxyArguments(port, id)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.resume();
  child.on('error', () => {});
  return { child, base: `http://127.0.0.1:${port}` };
}
async function waitForPrivate(peer) {
  for (let i = 0; i < 60; i += 1) {
    if (peer.child.exitCode !== null) break;
    try {
      const response = await request(peer.base, '/internal/health', { headers: { 'x-cove-bus': secret } });
      if (response.ok) return;
      if (response.status === 404) throw new Error('The staging bus secret or peer setup is invalid.');
    } catch (error) {
      if (error.message.includes('bus secret')) throw error;
    }
    await wait(500);
  }
  throw new Error('A staging private tunnel did not become ready.');
}
function connect(base, cookieValue) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws', {
    headers: { Origin: PUBLIC, cookie: cookieValue }, handshakeTimeout: 10_000,
  });
  const events = [];
  socket.on('error', () => {});
  socket.on('message', (raw) => { try { events.push(JSON.parse(String(raw))); } catch { /* ignore */ } });
  return { socket, events };
}
async function event(peer, match, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const found = peer.events.findIndex(match);
    if (found !== -1) return peer.events.splice(found, 1)[0];
    if (peer.socket.readyState === WebSocket.CLOSED) throw new Error(`${label}: socket closed`);
    await wait(100);
  }
  throw new Error(`${label}: timed out`);
}
async function voiceList(base) {
  const response = await request(base, '/internal/voice', { headers: { 'x-cove-bus': secret } });
  if (!response.ok) throw new Error('The private voice endpoint refused the staging bus secret.');
  return (await response.json()).members ?? [];
}

const tunnels = [];
const sockets = [];
try {
  // The URL and app are constants: credentials cannot be sent to a supplied
  // hostname or a redirect. Public access to internal routes must be refused,
  // even with the staging bus secret.
  for (const headers of [{}, { 'x-cove-bus': secret }]) {
    const response = await request(PUBLIC, '/internal/health', { headers });
    assert.equal(response.status, 404, 'public internal routes must be hidden');
  }
  console.log('ok   public internal routes are hidden');
  for (const id of ids.slice(0, 2)) tunnels.push(await tunnel(id));
  await Promise.all(tunnels.map(waitForPrivate));
  console.log('ok   two distinct Fly machines answer through private tunnels');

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
    assert.ok(guilds.some((guild) => /^staging voice/i.test(guild.name) &&
      (guild.channels ?? []).some((item) => item.id === channel && item.type === 'voice')),
      'use a voice channel inside a dedicated Staging Voice server');
    const admin = await request(base, '/api/admin/audit', { headers: { cookie: cookies[i] } });
    assert.equal(admin.status, 403, 'staging test accounts must not be operators');
  }
  assert.notEqual(users[0], users[1], 'use two different staging accounts');
  console.log('ok   private routes need the secret and test accounts cannot read the operator audit');
  const original = await Promise.all(tunnels.map((peer) => voiceList(peer.base)));
  if (original.some((entries) => entries.some((entry) => entry.channelId === channel || users.includes(entry.userId)))) {
    throw new Error('The staging test channel or account is already in voice; stop its call before running this check.');
  }
  sockets.push(connect(tunnels[0].base, cookies[0]), connect(tunnels[1].base, cookies[1]));
  await Promise.all(sockets.map((peer) => event(peer, (msg) => msg.type === 'ready', 'ready')));
  sockets[0].socket.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
  await event(sockets[0], (msg) => msg.type === 'voice:joined' && msg.channelId === channel, 'first join');
  sockets[1].socket.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
  const joined = await event(sockets[1], (msg) => msg.type === 'voice:joined' && msg.channelId === channel, 'second join');
  assert.ok(joined.peers.includes(users[0]), 'second machine must see the first voice seat');
  await event(sockets[0], (msg) => msg.type === 'voice:join' && msg.userId === users[1] && msg.channelId === channel, 'cross-machine join');
  const seats = await Promise.all(tunnels.map((peer) => voiceList(peer.base)));
  assert.ok(seats[0].some((entry) => entry.channelId === channel && entry.userId === users[0]));
  assert.ok(seats[1].some((entry) => entry.channelId === channel && entry.userId === users[1]));
  const marker = randomUUID();
  sockets[0].socket.send(JSON.stringify({ type: 'rtc', to: users[1], channelId: channel, data: { kind: 'staging-check', marker } }));
  await event(sockets[1], (msg) => msg.type === 'rtc' && msg.from === users[0] && msg.data?.marker === marker, 'cross-machine call data');
  sockets[1].socket.send(JSON.stringify({ type: 'voice:leave', channelId: channel }));
  await event(sockets[0], (msg) => msg.type === 'voice:leave' && msg.userId === users[1] && msg.channelId === channel, 'cross-machine leave');
  await event(sockets[1], (msg) => msg.type === 'voice:leave' && msg.userId === users[1] && msg.channelId === channel, 'own leave');
  sockets[0].socket.send(JSON.stringify({ type: 'voice:leave', channelId: channel }));
  await event(sockets[0], (msg) => msg.type === 'voice:leave' && msg.userId === users[0] && msg.channelId === channel, 'first own leave');
  const cleared = await Promise.all(tunnels.map((peer) => voiceList(peer.base)));
  assert.ok(cleared.every((entries) => !entries.some((entry) => users.includes(entry.userId))), 'test seats must clear on both machines');
  console.log('ok   voice join, call data and leave cross the two machines');
} catch (error) {
  let message = String(error?.message ?? 'error');
  for (const value of [secret, ...cookies, ...secrets.map((name) => process.env[name])]) {
    if (value) message = message.split(value).join('[redacted]');
  }
  console.error(`staging voice check failed: ${message}`);
  process.exitCode = 1;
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
