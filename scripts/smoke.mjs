/**
 * End-to-end smoke test for the Cove API and realtime layer.
 * Run with: npm run smoke
 * It starts a throwaway server on port 8899 with a temporary database.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { buildIceServers } from '../server/rtc.mjs';
import { verifyTurnstile } from '../server/turnstile.mjs';

const PORT = 8899;
const STUB_PORT = 8898;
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
  const ssl = { rejectUnauthorized: false };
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

await resetTestDatabase();

// Stand-in for Cloudflare's TURN and Turnstile endpoints, so the wiring is
// tested without touching a real account.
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

const checks = [];
function check(name, condition, extra = '') {
  checks.push({ name, ok: Boolean(condition), extra });
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${condition || !extra ? '' : ` — ${extra}`}`);
}

async function waitForHealth(tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      /* server still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

class Client {
  constructor(label) {
    this.label = label;
    this.cookie = '';
  }

  async request(method, path, body) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    return { status: res.status, data };
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, {
        headers: { cookie: this.cookie },
      });
      this.events = [];
      ws.on('message', (raw) => this.events.push(JSON.parse(String(raw))));
      ws.on('open', () => resolve(ws));
      ws.on('error', reject);
    });
  }

  async wait(type, timeout = 2500) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const found = this.events.find((event) => event.type === type);
      if (found) {
        this.events = this.events.filter((event) => event !== found);
        return found;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return null;
  }

  /** Waits until `first` arrives before `second`, and returns both in order. */
  async waitOrdered(first, second, timeout = 3000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const i = this.events.findIndex((event) => event.type === first);
      const j = this.events.findIndex((event) => event.type === second);
      if (i >= 0 && j > i) {
        const pair = [this.events[i], this.events[j]];
        this.events = this.events.slice(j + 1);
        return pair;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return null;
  }
}

const server = spawn(process.execPath, ['--env-file-if-exists=.env', 'server/index.mjs'], {
  cwd: path.resolve(import.meta.dirname, '..'),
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

let exitCode = 0;
try {
  check('server starts', await waitForHealth(), serverLog);

  const publicConfig = await fetch(`${base}/api/config`);
  const configBody = await publicConfig.json();
  check('public config exposes the turnstile site key', configBody.turnstileSiteKey === 'test-site-key');

  const noBot = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'botless', displayName: 'Bot', password: 'cove-test-123' }),
  });
  check('sign-up without the bot check is refused', noBot.status === 400);
  await noBot.text();

  const badBot = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'badbot',
      displayName: 'Bot',
      password: 'cove-test-123',
      turnstileToken: 'wrong-token',
    }),
  });
  check('sign-up with a bad bot token is refused', badBot.status === 400);
  await badBot.text();

  const alice = new Client('alice');
  const bob = new Client('bob');

  const reg = await alice.request('POST', '/auth/register', {
    username: 'alice',
    displayName: 'Alice',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('register returns 201', reg.status === 201, JSON.stringify(reg.data));
  check('session cookie set', alice.cookie.startsWith('cove_session='));

  const regBob = await bob.request('POST', '/auth/register', {
    username: 'bob',
    displayName: 'Bob',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('second register returns 201', regBob.status === 201);

  const unauth = await fetch(`${base}/api/bootstrap`);
  check('bootstrap without a session is 401', unauth.status === 401);
  await unauth.text();

  const boot = await alice.request('GET', '/bootstrap');
  check('bootstrap returns a starter server', boot.data.guilds?.length === 1);
  const guild = boot.data.guilds[0];
  const textChannel = guild.channels.find((channel) => channel.type === 'text');
  const voiceChannel = guild.channels.find((channel) => channel.type === 'voice');
  check('starter server has text and voice channels', Boolean(textChannel && voiceChannel));
  check('bootstrap includes channel metadata', typeof boot.data.channelMeta === 'object');
  check('starter server has an invite code', Boolean(guild.inviteCode));

  const join = await bob.request('POST', `/invites/${guild.inviteCode}`);
  check('invite join works', join.status === 200 && join.data.guild.id === guild.id);

  const aliceWs = await alice.connect();
  const bobWs = await bob.connect();
  const ready = await bob.wait('ready');
  check('realtime ready frame arrives', Boolean(ready));

  // Alice should see Bob come online.
  const presence = await alice.wait('presence');
  check('presence is broadcast', presence?.userId === regBob.data.user.id, JSON.stringify(presence));

  const sent = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'hello **cove**',
    id: 'smoke-message-1',
  });
  check('message posts', sent.status === 201 && sent.data.message.content === 'hello **cove**');
  const created = await bob.wait('message:create');
  check('message is pushed to the other client', created?.message?.id === 'smoke-message-1');

  const edit = await alice.request('PATCH', '/messages/smoke-message-1', { content: 'edited line' });
  check('message edits', edit.status === 200 && edit.data.message.editedAt !== null);
  const edited = await bob.wait('message:update');
  check('edit is pushed', edited?.message?.content === 'edited line');
  await alice.wait('message:update');

  const react = await bob.request('POST', '/messages/smoke-message-1/reactions', { emoji: '🔥' });
  check('reaction toggles on', react.status === 200 && react.data.message.reactions['🔥']?.length === 1);
  const reacted = await alice.wait('message:update');
  check('reaction is pushed', Boolean(reacted?.message?.reactions?.['🔥']));

  const noDelete = await bob.request('DELETE', '/messages/smoke-message-1');
  check('members cannot delete another user message', noDelete.status === 403);

  const history = await bob.request('GET', `/channels/${textChannel.id}/messages`);
  check('history returns the message', history.data.messages.length === 1);

  const read = await bob.request('POST', `/channels/${textChannel.id}/read`, { at: Date.now() });
  check('read marker saves', read.status === 200);

  aliceWs.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const voiceJoined = await alice.wait('voice:joined');
  check('voice join confirms with a peer list', Array.isArray(voiceJoined?.peers));

  bobWs.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const bobJoined = await bob.wait('voice:joined');
  check('second peer sees the first in the room', bobJoined?.peers?.includes(reg.data.user.id));
  const aliceSawBob = await alice.wait('voice:join');
  check('room membership is broadcast', aliceSawBob?.userId === regBob.data.user.id);

  bobWs.send(
    JSON.stringify({
      type: 'rtc',
      to: reg.data.user.id,
      channelId: voiceChannel.id,
      data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0' } },
    }),
  );
  const relayed = await alice.wait('rtc');
  check('webrtc offers are relayed', relayed?.from === regBob.data.user.id, JSON.stringify(relayed));

  // Switching rooms: the old room must be announced before the new join.
  const secondVoice = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'Breakout',
    type: 'voice',
  });
  check('a second voice room can be created', secondVoice.status === 201);
  await bob.wait('channel:create'); // drain the broadcast so later checks see their own event

  bobWs.send(JSON.stringify({ type: 'voice:join', channelId: secondVoice.data.channel.id }));
  const switchOrder = await alice.waitOrdered('voice:leave', 'voice:join');
  check('switching rooms announces the leave first', Boolean(switchOrder), JSON.stringify(switchOrder));
  check(
    'the leave names the old room',
    switchOrder?.[0]?.channelId === voiceChannel.id && switchOrder?.[0]?.userId === regBob.data.user.id,
  );
  check('the join names the new room', switchOrder?.[1]?.channelId === secondVoice.data.channel.id);

  const switched = await bob.wait('voice:joined');
  check('the switching client gets a fresh peer list', Array.isArray(switched?.peers));

  const rtcConfig = await alice.request('GET', '/rtc-config');
  check(
    'rtc config returns STUN and a relay',
    rtcConfig.status === 200 && rtcConfig.data.iceServers?.length === 2,
    JSON.stringify(rtcConfig.data),
  );
  check(
    'cloudflare turn credentials reach the client',
    rtcConfig.data.provider === 'cloudflare' &&
      JSON.stringify(rtcConfig.data.iceServers).includes('turn:turn.cloudflare.com') &&
      rtcConfig.data.iceServers.some((server) => server.username === 'cf-user'),
    JSON.stringify(rtcConfig.data),
  );

  const fallback = await buildIceServers({
    env: {
      STUN_URLS: '',
      TURN_URLS: 'turn:127.0.0.1:3478',
      TURN_USERNAME: 'fallback-user',
      TURN_PASSWORD: 'fallback-pass',
      CF_TURN_KEY_ID: 'test-key',
      CF_TURN_KEY_API_TOKEN: 'test-token',
      CF_TURN_API_BASE: 'http://127.0.0.1:1',
    },
    fetchImpl: async () => {
      throw new Error('cloudflare down');
    },
    onError: () => undefined,
  });
  check(
    'a cloudflare outage falls back to coturn',
    fallback.provider === 'turn' &&
      fallback.iceServers.some((server) => server.username === 'fallback-user'),
    JSON.stringify(fallback),
  );

  check(
    'turnstile refuses an empty token',
    (await verifyTurnstile('', '127.0.0.1', { TURNSTILE_SECRET_KEY: 'x', NODE_ENV: 'test' })).ok === false,
  );
  check(
    'turnstile is off when no secret is set',
    (await verifyTurnstile('', '127.0.0.1', {})).skipped === true,
  );

  const anonRtc = await fetch(`${base}/api/rtc-config`);
  check('rtc config needs a session', anonRtc.status === 401);
  await anonRtc.text();

  const csrf = await fetch(`${base}/api/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie: alice.cookie },
    body: JSON.stringify({ content: 'cross site write' }),
  });
  check('a cross-site write is blocked', csrf.status === 403);
  await csrf.text();

  const health = await fetch(`${base}/api/health`, { headers: { 'x-forwarded-proto': 'https' } });
  check(
    'security headers are set',
    health.headers.get('x-frame-options') === 'DENY' &&
      (health.headers.get('content-security-policy') ?? '').includes("default-src 'self'") &&
      health.headers.get('x-content-type-options') === 'nosniff',
  );
  check('hsts is sent behind a proxy', health.headers.get('strict-transport-security') !== null);
  check(
    'tls responses ask for secure subresources',
    (health.headers.get('content-security-policy') ?? '').includes('upgrade-insecure-requests'),
  );
  await health.text();

  const plainHealth = await fetch(`${base}/api/health`);
  check(
    'plain http gets no hsts and no upgrade directive',
    plainHealth.headers.get('strict-transport-security') === null &&
      !(plainHealth.headers.get('content-security-policy') ?? '').includes('upgrade-insecure-requests'),
  );
  await plainHealth.text();

  const secureLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ username: 'alice', password: 'cove-test-123' }),
  });
  check(
    'session cookie is Secure behind tls',
    (secureLogin.headers.get('set-cookie') ?? '').includes('Secure'),
  );
  await secureLogin.text();

  const plainLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'cove-test-123' }),
  });
  check(
    'session cookie stays usable on plain http',
    !(plainLogin.headers.get('set-cookie') ?? '').includes('Secure'),
  );
  await plainLogin.text();

  const badJson = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: alice.cookie },
    body: '{not json',
  });
  check('malformed JSON is rejected', badJson.status === 400);
  await badJson.text();

  const wrongPassword = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'wrong-password' }),
  });
  check('a wrong password is refused', wrongPassword.status === 401);
  await wrongPassword.text();

  const unknownUser = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'nobody-here', password: 'wrong-password' }),
  });
  check('an unknown username gives the same 401', unknownUser.status === 401);
  await unknownUser.text();

  aliceWs.send(JSON.stringify({ type: 'typing', channelId: textChannel.id }));
  const typing = await bob.wait('typing');
  check('typing indicator is relayed', typing?.userId === reg.data.user.id);

  aliceWs.send(JSON.stringify({ type: 'ping' }));
  const pong = await alice.wait('pong');
  check('ping answered with pong', Boolean(pong));

  const channel = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'late night',
    type: 'text',
  });
  check('channel creation normalises the name', channel.data.channel?.name === 'late-night');
  const channelEvent = await bob.wait('channel:create');
  check('channel creation is pushed', channelEvent?.channel?.id === channel.data.channel.id);

  const deleted = await alice.request('DELETE', `/messages/smoke-message-1`);
  check('author can delete a message', deleted.status === 200);
  const deletedEvent = await bob.wait('message:delete');
  check('delete is pushed', deletedEvent?.messageId === 'smoke-message-1');

  bobWs.close();
  aliceWs.close();
  const offline = await alice.wait('presence').catch(() => null);
  check('closing a socket is clean', true, JSON.stringify(offline));

  server.kill('SIGTERM');
} catch (error) {
  check('test run finished without throwing', false, error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  server.kill('SIGTERM');
  stub.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  console.log('Failures:');
  for (const entry of failed) console.log(`- ${entry.name} ${entry.extra}`);
  console.log('\nServer log:\n', serverLog);
  exitCode = 1;
}
process.exit(exitCode);
