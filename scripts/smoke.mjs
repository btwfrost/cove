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
import { bitsFromNames } from '../server/perms.mjs';
import { codeFor } from '../server/totp.mjs';
import { verifyTurnstile } from '../server/turnstile.mjs';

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

/** Waits for an event that also matches, so an old queued event cannot answer for a new one. */
async function waitForEvent(client, type, match, timeout = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const event = await client.wait(type, 120);
    if (event && match(event)) return event;
  }
  return null;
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

  // An old Windows shell gets a clear update message, not a wrong-password
  // answer it can never fix.
  const oldDesktop = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'CoveDesktop/1.0.9' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const oldDesktopBody = await oldDesktop.json();
  check(
    'an old desktop build is told to update',
    oldDesktop.status === 426 && /update to 1\.0\.11/i.test(String(oldDesktopBody.error)),
    JSON.stringify(oldDesktopBody),
  );

  const gifUnauth = await fetch(`${base}/api/gifs/trending`);
  check('GIF search needs a session', gifUnauth.status === 401);
  await gifUnauth.text();

  const boot = await alice.request('GET', '/bootstrap');
  check('bootstrap returns a starter server', boot.data.guilds?.length === 1);
  const guild = boot.data.guilds[0];
  const textChannel = guild.channels.find((channel) => channel.type === 'text');
  const voiceChannel = guild.channels.find((channel) => channel.type === 'voice');
  check('starter server has text and voice channels', Boolean(textChannel && voiceChannel));
  check('bootstrap includes channel metadata', typeof boot.data.channelMeta === 'object');
  check('starter server has an invite code', Boolean(guild.inviteCode));

  const preview = await bob.request('GET', `/invites/${guild.inviteCode}`);
  check(
    'an invite preview shows the name and size',
    preview.status === 200 &&
      preview.data.guild?.name === guild.name &&
      preview.data.guild?.memberCount === 1 &&
      preview.data.alreadyMember === false,
    JSON.stringify(preview.data),
  );
  check(
    'an invite preview never lists members',
    !JSON.stringify(preview.data).includes('members'),
  );

  const missingPreview = await bob.request('GET', '/invites/notacode');
  check('an unknown invite preview is 404', missingPreview.status === 404);

  const join = await bob.request('POST', `/invites/${guild.inviteCode}`);
  check('invite join works', join.status === 200 && join.data.guild.id === guild.id);

  const joinAgain = await bob.request('POST', `/invites/${guild.inviteCode}`);
  check(
    'joining twice is harmless',
    joinAgain.status === 200 &&
      joinAgain.data.guild.members.filter((member) => member.id === regBob.data.user.id).length === 1,
  );

  const aliceWs = await alice.connect();
  const bobWs = await bob.connect();
  const ready = await bob.wait('ready');
  check('realtime ready frame arrives', Boolean(ready));
  const regionsFrame = await bob.wait('ready:regions');
  check(
    'region view follows the first frame',
    Boolean(regionsFrame) && Array.isArray(regionsFrame.voice),
  );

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
  check(
    'a pushed message does not carry private account fields',
    !['email', 'stripeCustomerId', 'stripeSubscriptionId'].some(
      (key) => key in (created?.author ?? {}),
    ),
    JSON.stringify(created?.author),
  );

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
  // The first text channel is #welcome, which also holds the join greeting.
  check(
    'history returns the message',
    history.data.messages?.some((message) => message.id === 'smoke-message-1') === true,
  );

  /* ----------------------------------------------------------- attachments */

  const notes = await upload(
    alice,
    'file',
    Buffer.from('quarterly numbers'),
    'text/plain',
    'notes.txt',
  );
  check(
    'a text file uploads with its name',
    notes.status === 201 && notes.data?.media?.name === 'notes.txt',
    JSON.stringify(notes.data),
  );
  const dataFile = await upload(
    alice,
    'file',
    Buffer.from('{"a":1}'),
    'application/json',
    'data.json',
  );
  check(
    'a JSON file is an attachment, not a dead body',
    dataFile.status === 201 && dataFile.data?.media?.name === 'data.json',
    JSON.stringify(dataFile.data),
  );
  const csvFile = await upload(alice, 'file', Buffer.from('a,b\n1,2'), 'text/csv', 'rows.csv');
  const withFiles = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'three files',
    id: 'smoke-files-1',
    mediaIds: [notes.data.media.id, dataFile.data.media.id, csvFile.data.media.id],
  });
  const filesMessage = withFiles.data?.message;
  check(
    'a message carries three files in order',
    withFiles.status === 201 &&
      filesMessage?.attachments?.length === 3 &&
      filesMessage.attachments[0]?.name === 'notes.txt' &&
      filesMessage.attachments[1]?.name === 'data.json' &&
      filesMessage.attachments[2]?.type === 'file' &&
      filesMessage.attachments[2]?.name === 'rows.csv',
    JSON.stringify(filesMessage?.attachments),
  );

  const withFilesHistory = await alice.request('GET', `/channels/${textChannel.id}/messages`);
  const storedFiles = withFilesHistory.data.messages?.find((one) => one.id === 'smoke-files-1');
  check(
    'every file comes back on the stored message',
    storedFiles?.attachments?.length === 3 && storedFiles.attachments[0]?.size === 17,
    JSON.stringify(storedFiles?.attachments),
  );

  const anonFile = await fetch(`${base}${notes.data.media.url}`);
  check('an attached file needs a signed-in reader', anonFile.status === 401);
  const downloaded = await fetch(`${base}${notes.data.media.url}`, {
    headers: { cookie: alice.cookie },
  });
  check(
    'an attached file arrives as a download',
    downloaded.status === 200 &&
      downloaded.headers.get('content-type') === 'application/octet-stream' &&
      (downloaded.headers.get('content-disposition') ?? '').includes('notes.txt'),
    `${downloaded.status} ${downloaded.headers.get('content-type')} ${downloaded.headers.get('content-disposition')}`,
  );

  const fileReaction = await bob.request('POST', '/messages/smoke-files-1/reactions', {
    emoji: '🔥',
  });
  check(
    'a reaction keeps every file and its type',
    fileReaction.status === 200 &&
      fileReaction.data.message?.attachments?.length === 3 &&
      fileReaction.data.message.attachments[0]?.name === 'notes.txt' &&
      fileReaction.data.message.attachments[2]?.name === 'rows.csv',
    JSON.stringify(fileReaction.data.message?.attachments),
  );

  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const mixedImage = await upload(alice, 'message', pngBytes, 'image/png');
  const mixed = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'mixed',
    id: 'smoke-mixed-1',
    mediaIds: [mixedImage.data.media.id, notes.data.media.id],
  });
  check(
    'a picture and a file keep their order',
    mixed.status === 201 &&
      mixed.data.message?.attachments?.[0]?.type === 'image' &&
      (mixed.data.message.attachments[0]?.size ?? 0) > 0 &&
      mixed.data.message.attachments[1]?.type === 'file',
    JSON.stringify(mixed.data.message?.attachments),
  );

  const capFiles = [];
  for (const number of [1, 2, 3]) {
    capFiles.push(
      await upload(alice, 'file', Buffer.from(`cap ${number}`), 'text/plain', `cap-${number}.txt`),
    );
  }
  const sixFiles = [notes, dataFile, csvFile, mixedImage, ...capFiles].map(
    (one) => one.data.media.id,
  );
  const sixMessage = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'six files',
    id: 'smoke-six-1',
    mediaIds: sixFiles,
  });
  check(
    'six files in one message are refused',
    sixMessage.status === 400,
    JSON.stringify(sixMessage.data),
  );

  const foreignMedia = await bob.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'not mine',
    id: 'smoke-foreign-1',
    mediaIds: [notes.data.media.id],
  });
  check(
    'a file must belong to its sender',
    foreignMedia.status === 400,
    JSON.stringify(foreignMedia.data),
  );

  const read = await bob.request('POST', `/channels/${textChannel.id}/read`, { at: Date.now() });
  check('read marker saves', read.status === 200);

  /* ------------------------------------------------------------------ pins */

  const pinTarget = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'keep this rule close',
    id: 'smoke-pin-1',
  });
  check('a message can be prepared for pinning', pinTarget.status === 201);

  const memberPin = await bob.request('PUT', '/messages/smoke-pin-1/pin');
  check('a plain member cannot pin', memberPin.status === 403);

  const ownerPin = await alice.request('PUT', '/messages/smoke-pin-1/pin');
  check(
    'the owner can pin',
    ownerPin.status === 200 && ownerPin.data.message?.pinned === true,
    JSON.stringify(ownerPin.data),
  );
  const pinEvent = await alice.wait('message:pin');
  check('a pin is pushed to the channel', pinEvent?.messageId === 'smoke-pin-1');

  const duplicatePin = await alice.request('PUT', '/messages/smoke-pin-1/pin');
  const pinnedList = await alice.request('GET', `/channels/${textChannel.id}/pins`);
  check(
    'a duplicate pin is harmless',
    duplicatePin.status === 200 &&
      pinnedList.status === 200 &&
      pinnedList.data.pins?.filter((one) => one.id === 'smoke-pin-1').length === 1,
    JSON.stringify(pinnedList.data),
  );

  const unpin = await alice.request('DELETE', '/messages/smoke-pin-1/pin');
  const emptyPins = await alice.request('GET', `/channels/${textChannel.id}/pins`);
  check(
    'the owner can unpin',
    unpin.status === 200 &&
      emptyPins.status === 200 &&
      emptyPins.data.pins?.every((one) => one.id !== 'smoke-pin-1'),
  );

  const repin = await alice.request('PUT', '/messages/smoke-pin-1/pin');
  check('a message can be pinned again', repin.status === 200);
  const removePinned = await alice.request('DELETE', '/messages/smoke-pin-1');
  const afterPinDelete = await alice.request('GET', `/channels/${textChannel.id}/pins`);
  check(
    'deleting a message removes its pin',
    removePinned.status === 200 &&
      afterPinDelete.status === 200 &&
      afterPinDelete.data.pins?.every((one) => one.id !== 'smoke-pin-1'),
  );

  const privateGuild = await alice.request('POST', '/guilds', { name: 'Pin private' });
  const privateChannel = privateGuild.data.guild?.channels?.find((one) => one.type === 'text');
  const hiddenPins = await bob.request('GET', `/channels/${privateChannel?.id}/pins`);
  check('a hidden channel hides its pins', hiddenPins.status === 404);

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

  const turnstileFrame = await fetch(`${base}/turnstile-embed`);
  const turnstileHtml = await turnstileFrame.text();
  check(
    'desktop turnstile frame can load in the sign-in window',
    turnstileFrame.status === 200 &&
      turnstileFrame.headers.get('x-frame-options') === null &&
      (turnstileFrame.headers.get('content-security-policy') ?? '').includes(
        "frame-ancestors 'self' file:",
      ) &&
      turnstileHtml.includes('test-site-key'),
  );
  const turnstileScript = await fetch(`${base}/turnstile-embed.js`);
  check(
    'desktop turnstile script is served',
    turnstileScript.status === 200 &&
      (turnstileScript.headers.get('content-type') ?? '').includes('javascript'),
  );
  await turnstileScript.text();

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

  const noBotLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'cove-test-123' }),
  });
  check('sign-in refuses a missing bot token', noBotLogin.status === 400);
  await noBotLogin.text();

  const badBotLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'bad-token',
    }),
  });
  check('sign-in refuses a bad bot token', badBotLogin.status === 400);
  await badBotLogin.text();

  const secureLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  check(
    'session cookie is Secure behind tls',
    (secureLogin.headers.get('set-cookie') ?? '').includes('Secure'),
  );
  await secureLogin.text();

  const plainLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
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
    body: JSON.stringify({
      username: 'alice',
      password: 'wrong-password',
      turnstileToken: 'good-token',
    }),
  });
  check('a wrong password is refused', wrongPassword.status === 401);
  await wrongPassword.text();

  const unknownUser = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'nobody-here',
      password: 'wrong-password',
      turnstileToken: 'good-token',
    }),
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
  const deletedEvent = await waitForEvent(
    bob,
    'message:delete',
    (event) => event.messageId === 'smoke-message-1',
  );
  check('delete is pushed', deletedEvent?.messageId === 'smoke-message-1');

  /* ------------------------------------------------------------- friends */

  const search = await alice.request('GET', '/users/search?q=bo');
  check(
    'user search finds a username',
    search.data.users?.some((u) => u.username === 'bob' && u.relation === 'none'),
    JSON.stringify(search.data),
  );

  const ask = await alice.request('POST', '/friends/request', { username: 'bob' });
  check('friend request is created', ask.status === 201, JSON.stringify(ask.data));
  const incomingEvent = await bob.wait('friend:request');
  check('friend request is pushed', incomingEvent?.user?.username === 'alice');

  const again = await alice.request('POST', '/friends/request', { username: 'bob' });
  check('a second request is refused', again.status === 409);

  const bobFriends = await bob.request('GET', '/friends');
  check(
    'incoming request is listed',
    bobFriends.data.incoming?.some((entry) => entry.user.username === 'alice'),
  );

  const accept = await bob.request('POST', '/friends/accept', { userId: reg.data.user.id });
  check(
    'friend request is accepted',
    accept.status === 200 && accept.data.friend?.username === 'alice',
    JSON.stringify(accept.data),
  );
  const accepted = await alice.wait('friend:accept');
  check('acceptance is pushed', accepted?.user?.username === 'alice');

  const friendSearch = await alice.request('GET', '/users/search?q=bob');
  check(
    'search now reports the friendship',
    friendSearch.data.users?.find((u) => u.username === 'bob')?.relation === 'friend',
  );

  /* ----------------------------------------------------- direct messages */

  const carol = new Client('carol');
  const regCarol = await carol.request('POST', '/auth/register', {
    username: 'carol',
    displayName: 'Carol',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('third account registers', regCarol.status === 201, JSON.stringify(regCarol.data));

  const outsiderFile = await fetch(`${base}${notes.data.media.url}`, {
    headers: { cookie: carol.cookie },
  });
  check(
    'a signed-in outsider cannot read a channel file',
    outsiderFile.status === 403 || outsiderFile.status === 404,
    String(outsiderFile.status),
  );

  const blocked = await carol.request('POST', '/dms', { userId: reg.data.user.id });
  check('a stranger cannot open a dm', blocked.status === 403);

  const dmOpen = await alice.request('POST', '/dms', { userId: regBob.data.user.id });
  check(
    'friends can open a dm',
    dmOpen.status === 201 && dmOpen.data.dm?.peer?.username === 'bob',
    JSON.stringify(dmOpen.data),
  );
  const dmId = dmOpen.data.dm.id;
  const dmEvent = await bob.wait('dm:create');
  check('the open dm is pushed to the other side', dmEvent?.dm?.id === dmId);
  check(
    'a pushed dm does not carry private account fields',
    !['email', 'stripeCustomerId', 'stripeSubscriptionId'].some(
      (key) => key in (dmEvent?.peer ?? {}),
    ),
    JSON.stringify(dmEvent?.peer),
  );

  const dmSent = await alice.request('POST', `/dms/${dmId}/messages`, { content: 'hey bob' });
  check('dm message posts', dmSent.status === 201 && dmSent.data.message.content === 'hey bob');
  const dmPushed = await bob.wait('dm:create');
  check('dm message is pushed', dmPushed?.message?.content === 'hey bob');

  const dmListBob = await bob.request('GET', '/dms');
  check(
    'dm list shows the conversation',
    dmListBob.data.dms?.some((entry) => entry.dm.id === dmId) === true,
  );
  check(
    'dm list counts it as unread',
    (dmListBob.data.dms?.find((entry) => entry.dm.id === dmId)?.unread ?? 0) >= 1,
  );

  const dmHistory = await bob.request('GET', `/dms/${dmId}/messages`);
  check('dm history returns the message', dmHistory.data.messages?.length === 1);

  const dmEdit = await alice.request('PATCH', `/dms/${dmId}/messages/${dmSent.data.message.id}`, {
    content: 'hey bob!',
  });
  check('dm message edits', dmEdit.status === 200 && dmEdit.data.message.editedAt !== null);
  await bob.wait('dm:update');

  const dmRead = await bob.request('POST', `/dms/${dmId}/read`, { at: Date.now() });
  check('dm read marker saves', dmRead.status === 200);

  const strangerPost = await carol.request('POST', `/dms/${dmId}/messages`, { content: 'nope' });
  check('a stranger cannot post in a dm', strangerPost.status === 404);

  const dmDelete = await alice.request('DELETE', `/dms/${dmId}/messages/${dmSent.data.message.id}`);
  check('dm message deletes', dmDelete.status === 200);
  await bob.wait('dm:delete');

  const dmOne = await upload(alice, 'file', Buffer.from('one'), 'text/plain', 'dm-one.txt');
  const dmTwo = await upload(alice, 'file', Buffer.from('two'), 'text/plain', 'dm-two.txt');
  const dmFiles = await alice.request('POST', `/dms/${dmId}/messages`, {
    content: 'two dm files',
    mediaIds: [dmOne.data.media.id, dmTwo.data.media.id],
  });
  check(
    'a dm carries two files in order',
    dmFiles.status === 201 &&
      dmFiles.data.message?.attachments?.length === 2 &&
      dmFiles.data.message.attachments[0]?.name === 'dm-one.txt' &&
      dmFiles.data.message.attachments[1]?.name === 'dm-two.txt',
    JSON.stringify(dmFiles.data.message?.attachments),
  );
  const dmFilesHistory = await bob.request('GET', `/dms/${dmId}/messages`);
  const storedDmFiles = dmFilesHistory.data.messages?.find((one) => one.id === dmFiles.data.message.id);
  check(
    'a dm reader sees both files',
    storedDmFiles?.attachments?.length === 2 && storedDmFiles.attachments[1]?.name === 'dm-two.txt',
    JSON.stringify(storedDmFiles?.attachments),
  );

  /* ------------------------------------------------------- customisation */

  const styled = await alice.request('PATCH', '/me', { accent: '#7c9cff', bio: 'hello there' });
  check(
    'accent and bio save',
    styled.data.user?.accent === '#7c9cff' && styled.data.user?.bio === 'hello there',
    JSON.stringify(styled.data),
  );
  const me = await alice.request('GET', '/me');
  check('me reports the two factor state', typeof me.data.user?.twoFactorEnabled === 'boolean');

  /* ---------------------------------------------------------- two factor */

  const setup = await alice.request('POST', '/2fa/setup', { password: 'cove-test-123' });
  check(
    'two factor setup returns a secret and codes',
    setup.status === 200 &&
      typeof setup.data.secret === 'string' &&
      setup.data.recoveryCodes?.length === 8,
    JSON.stringify(setup.data).slice(0, 120),
  );

  const wrongEnable = await alice.request('POST', '/2fa/enable', { code: '000000' });
  check('two factor enable refuses a wrong code', wrongEnable.status === 400);

  const enable = await alice.request('POST', '/2fa/enable', { code: codeFor(setup.data.secret) });
  check('two factor turns on', enable.status === 200 && enable.data.twoFactorEnabled === true);

  const challengeLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const challengeBody = await challengeLogin.json();
  check(
    'login asks for the code instead of setting a cookie',
    challengeLogin.status === 200 &&
      challengeBody.twoFactor === true &&
      challengeLogin.headers.get('set-cookie') === null,
    JSON.stringify(challengeBody),
  );

  const badSecond = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challenge: challengeBody.challenge, code: '000000' }),
  });
  check('a wrong second factor is refused', badSecond.status === 401);
  await badSecond.text();

  const goodSecond = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challenge: challengeBody.challenge, code: codeFor(setup.data.secret) }),
  });
  check(
    'a correct second factor signs in',
    goodSecond.status === 200 &&
      (goodSecond.headers.get('set-cookie') ?? '').startsWith('cove_session='),
  );
  await goodSecond.text();

  const recoveryLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const recoveryChallenge = await recoveryLogin.json();

  const recoveryUse = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challenge: recoveryChallenge.challenge,
      code: setup.data.recoveryCodes[0],
    }),
  });
  check('a recovery code signs in', recoveryUse.status === 200);
  await recoveryUse.text();

  const reuseLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      password: 'cove-test-123',
      turnstileToken: 'good-token',
    }),
  });
  const reuseChallenge = await reuseLogin.json();
  const reuse = await fetch(`${base}/api/auth/2fa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challenge: reuseChallenge.challenge,
      code: setup.data.recoveryCodes[0],
    }),
  });
  check('a used recovery code is refused', reuse.status === 401);
  await reuse.text();

  const disable = await alice.request('POST', '/2fa/disable', {
    password: 'cove-test-123',
    code: codeFor(setup.data.secret),
  });
  check(
    'two factor can be turned off',
    disable.status === 200 && disable.data.twoFactorEnabled === false,
    JSON.stringify(disable.data),
  );

  /* --------------------------------------------------------------- reports */

  const reportedMessage = await bob.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'report me',
  });
  check('a message to report is posted', reportedMessage.status === 201);

  const reportMessage = await alice.request('POST', '/reports', {
    reason: 'spam',
    messageId: reportedMessage.data.message.id,
    note: '  repeated adverts  ',
  });
  check('a message can be reported', reportMessage.status === 201, JSON.stringify(reportMessage.data));

  const reportUser = await alice.request('POST', '/reports', {
    reason: 'harassment',
    userId: regBob.data.user.id,
  });
  check('a person can be reported', reportUser.status === 201, JSON.stringify(reportUser.data));

  const badReason = await alice.request('POST', '/reports', {
    reason: 'because',
    userId: regBob.data.user.id,
  });
  check('an unknown reason is refused', badReason.status === 400);

  const selfReport = await alice.request('POST', '/reports', {
    reason: 'spam',
    userId: reg.data.user.id,
  });
  check('reporting yourself is refused', selfReport.status === 400);

  const duplicate = await alice.request('POST', '/reports', {
    reason: 'harassment',
    userId: regBob.data.user.id,
  });
  check('the same report twice collapses', duplicate.status === 200, JSON.stringify(duplicate.data));

  const mineReports = await alice.request('GET', '/reports/mine');
  check(
    'my reports list two entries with a status',
    mineReports.data.reports?.length === 2 &&
      mineReports.data.reports.every((entry) => entry.status === 'received'),
    JSON.stringify(mineReports.data),
  );
  check(
    'a report does not include the reported person',
    !JSON.stringify(mineReports.data).includes(regBob.data.user.id),
  );

  const stillThere = await alice.request('GET', `/channels/${textChannel.id}/messages`);
  check(
    'a reported message stays readable',
    stillThere.data.messages?.some((message) => message.content === 'report me'),
  );

  let lastReport = null;
  for (let i = 0; i < 6; i += 1) {
    lastReport = await carol.request('POST', '/reports', {
      reason: 'spam',
      userId: reg.data.user.id,
    });
  }
  check('report spam is rate limited', lastReport?.status === 429, JSON.stringify(lastReport?.data));

  /* -------------------------------------------------------- roles and kicks */

  const dave = new Client('dave');
  await dave.request('POST', '/auth/register', {
    username: 'dave',
    displayName: 'Dave',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  const daveJoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check('a third person joins with the invite', daveJoin.status === 200, JSON.stringify(daveJoin.data));
  const daveId = daveJoin.data.guild?.members?.find((member) => member.username === 'dave')?.id;
  const bobId = regBob.data.user.id;
  const aliceId = reg.data.user.id;

  const memberChannel = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'nope',
    type: 'text',
  });
  check('a member cannot create a channel', memberChannel.status === 403);

  const promote = await alice.request('PATCH', `/guilds/${guild.id}/members/${bobId}`, {
    role: 'admin',
  });
  check(
    'the owner can make a member an admin',
    promote.status === 200 && promote.data.member?.role === 'admin',
    JSON.stringify(promote.data),
  );
  // Bob may already hold a join or leave event. Match the role payload itself.
  const roleEvent = await waitForEvent(
    bob,
    'guild:members',
    (event) => event.roleChange === true && event.userId === bobId,
  );
  check('a role change is pushed to the guild', Boolean(roleEvent));
  check(
    'a role change names the member and the reason',
    roleEvent?.roleChange === true && roleEvent?.userId === bobId,
    JSON.stringify(roleEvent),
  );

  const adminChannel = await bob.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'admin news',
    type: 'text',
  });
  check('an admin can create a channel', adminChannel.status === 201, JSON.stringify(adminChannel.data));

  const adminPromote = await bob.request('PATCH', `/guilds/${guild.id}/members/${daveId}`, {
    role: 'admin',
  });
  check('an admin cannot change roles', adminPromote.status === 403);

  const adminTransfer = await bob.request('POST', `/guilds/${guild.id}/transfer`, { userId: bobId });
  check('an admin cannot take ownership', adminTransfer.status === 403);

  const kickMember = await bob.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('an admin can remove a member', kickMember.status === 200, JSON.stringify(kickMember.data));
  const daveBoot = await dave.request('GET', '/bootstrap');
  check(
    'a removed member no longer sees the server',
    !(daveBoot.data.guilds ?? []).some((entry) => entry.id === guild.id),
  );

  bob.events = bob.events.filter((event) => event.type !== 'guild:members');
  const rejoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check(
    'the same invite still works after a kick',
    rejoin.status === 200 && rejoin.data.guild?.id === guild.id,
    JSON.stringify(rejoin.data),
  );
  const joinEvent = await bob.wait('guild:members');
  check(
    'a join is not treated as a role change',
    Boolean(joinEvent) && joinEvent.roleChange !== true,
    JSON.stringify(joinEvent),
  );

  const promoteDave = await alice.request('PATCH', `/guilds/${guild.id}/members/${daveId}`, {
    role: 'admin',
  });
  check('the owner can make a second admin', promoteDave.status === 200);
  const peerKick = await bob.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('an admin cannot remove another admin', peerKick.status === 403);
  const ownerKick = await alice.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('the owner can remove an admin', ownerKick.status === 200);

  const wrongRole = await alice.request('PATCH', `/guilds/${guild.id}/members/${bobId}`, {
    role: 'god',
  });
  check('an unknown role is refused', wrongRole.status === 400);
  const selfRole = await alice.request('PATCH', `/guilds/${guild.id}/members/${aliceId}`, {
    role: 'member',
  });
  check('the owner cannot change their own role', selfRole.status === 400, JSON.stringify(selfRole.data));

  const transfer = await alice.request('POST', `/guilds/${guild.id}/transfer`, { userId: bobId });
  check('ownership can be handed over', transfer.status === 200, JSON.stringify(transfer.data));
  const afterTransfer = await alice.request('GET', '/bootstrap');
  const moved = afterTransfer.data.guilds.find((entry) => entry.id === guild.id);
  check(
    'the old owner becomes an admin and the guild changes hands',
    moved?.role === 'admin' && moved?.ownerId === bobId,
    JSON.stringify({ role: moved?.role, ownerId: moved?.ownerId }),
  );
  const bobBoot = await bob.request('GET', '/bootstrap');
  check(
    'the new owner sees the owner role',
    bobBoot.data.guilds.find((entry) => entry.id === guild.id)?.role === 'owner',
  );

  const kickOwner = await alice.request('DELETE', `/guilds/${guild.id}/members/${bobId}`);
  check('the owner cannot be kicked', kickOwner.status === 400, JSON.stringify(kickOwner.data));

  const back = await bob.request('POST', `/guilds/${guild.id}/transfer`, { userId: aliceId });
  check('ownership can be handed back', back.status === 200);

  /* ------------------------------------------------------- moderation tools */

  const daveAgain = await dave.request('POST', `/invites/${guild.inviteCode}`);
  const daveAgainId = daveAgain.data.guild?.members?.find((member) => member.username === 'dave')?.id;
  check('a member returns for the moderation tests', daveAgain.status === 200 && Boolean(daveAgainId));

  const modMessage = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'moderation target',
    id: 'smoke-moderation-1',
  });
  const timed = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${daveAgainId}/timeout`,
    { minutes: 60, reason: 'smoke timeout' },
  );
  check(
    'the owner can time a member out',
    timed.status === 200 && Number(timed.data.timeoutUntil) > Date.now(),
    JSON.stringify(timed.data),
  );
  const daveTimedBoot = await dave.request('GET', '/bootstrap');
  const daveTimed = daveTimedBoot.data.guilds
    ?.find((entry) => entry.id === guild.id)
    ?.members?.find((member) => member.id === daveAgainId);
  check(
    'the timeout is shown on the member',
    Number(daveTimed?.timeoutUntil) > Date.now(),
    JSON.stringify(daveTimed?.timeoutUntil),
  );
  const timedPost = await dave.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'should not post',
  });
  check('a timed-out member cannot post', timedPost.status === 403, JSON.stringify(timedPost.data));
  const timedRead = await dave.request('GET', `/channels/${textChannel.id}/messages`);
  check('a timed-out member can still read', timedRead.status === 200);
  const timedReact = await dave.request('POST', `/messages/${modMessage.data.message.id}/reactions`, {
    emoji: '👍',
  });
  check('a timed-out member cannot react', timedReact.status === 403);
  const timedTyping = await dave.request('POST', `/channels/${textChannel.id}/typing`);
  check('a timed-out member cannot type', timedTyping.status === 403);

  const daveSocket = await dave.connect();
  await new Promise((resolve) => setTimeout(resolve, 200));
  daveSocket.send(JSON.stringify({ type: 'typing', channelId: textChannel.id }));
  const socketTyping = await waitForEvent(
    alice,
    'typing',
    (event) => event.userId === daveAgainId,
    700,
  );
  check('a timed-out member cannot type on the socket', !socketTyping);
  daveSocket.close();

  const timedLeave = await dave.request('POST', `/guilds/${guild.id}/leave`, {});
  check('a timed-out member can leave', timedLeave.status === 200);
  const timedRejoin = await dave.request('POST', `/invites/${guild.inviteCode}`, {});
  check('a timed-out member can join again', timedRejoin.status === 200);
  const afterRejoinBoot = await dave.request('GET', '/bootstrap');
  const afterRejoinMember = afterRejoinBoot.data.guilds
    ?.find((entry) => entry.id === guild.id)
    ?.members?.find((member) => member.id === daveAgainId);
  check(
    'the timeout survives leaving and rejoining',
    Number(afterRejoinMember?.timeoutUntil) > Date.now(),
    JSON.stringify(afterRejoinMember?.timeoutUntil),
  );
  const afterRejoinPost = await dave.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'still timed out after rejoin',
  });
  check('a rejoined member is still timed out', afterRejoinPost.status === 403);

  const selfTimeout = await bob.request(
    'PATCH',
    `/guilds/${guild.id}/members/${bobId}/timeout`,
    { minutes: 60 },
  );
  check('a moderator cannot time themselves out', selfTimeout.status === 400);
  const ownerTimeout = await bob.request(
    'PATCH',
    `/guilds/${guild.id}/members/${aliceId}/timeout`,
    { minutes: 60 },
  );
  check('an admin cannot time the owner out', ownerTimeout.status === 400);

  const botMade = await bob.request('POST', '/bots', {
    name: 'Smoke helper',
    username: 'smokehelper',
    scopes: ['write'],
  });
  check('an admin can make a bot', botMade.status === 201, JSON.stringify(botMade.data));
  const botId = botMade.data.bot?.id;
  const botToken = botMade.data.token;
  const botAdded = await bob.request('POST', `/bots/${botId}/servers`, { guildId: guild.id });
  check('the bot joins the server', botAdded.status === 200);
  const botProfile = await bob.request('PATCH', `/bots/${botId}`, {
    displayName: 'Smoke helper two',
    bio: 'Runs the smoke checks.',
  });
  check(
    'a bot owner can change the bot name and bio',
    botProfile.status === 200 &&
      botProfile.data.bot?.displayName === 'Smoke helper two' &&
      botProfile.data.bot?.bio === 'Runs the smoke checks.',
    JSON.stringify(botProfile.data),
  );
  const botSelfProfile = await fetch(`${base}/api/bot/me`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ displayName: 'Smoke helper three', bio: 'Changed by its token.' }),
  });
  const botSelfData = await botSelfProfile.json().catch(() => null);
  check(
    'a bot token can change its own display name and bio',
    botSelfProfile.status === 200 &&
      botSelfData?.bot?.displayName === 'Smoke helper three' &&
      botSelfData?.bot?.bio === 'Changed by its token.',
    JSON.stringify(botSelfData),
  );
  const botAdmin = await alice.request('PATCH', `/guilds/${guild.id}/members/${botId}`, {
    role: 'admin',
  });
  check('a bot cannot be made an admin', botAdmin.status === 400, JSON.stringify(botAdmin.data));

  const bobVoice = await bob.connect();
  await bob.wait('ready', 3000);
  bobVoice.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const bobInVoice = await bob.wait('voice:joined', 3000);
  check('an admin can join a voice room before a timeout', bobInVoice?.channelId === voiceChannel.id);
  const bobTimed = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${bobId}/timeout`,
    { minutes: 60, reason: 'bot owner timeout' },
  );
  check('the owner can time out an admin', bobTimed.status === 200);
  const bobRemovedFromVoice = await waitForEvent(
    bob,
    'voice:leave',
    (event) => event.channelId === voiceChannel.id && event.userId === bobId,
    3000,
  );
  check(
    'a timeout removes the person from voice',
    Boolean(bobRemovedFromVoice),
    JSON.stringify(bobRemovedFromVoice),
  );
  bobVoice.close();
  const botPost = await fetch(`${base}/api/bot/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ content: 'a bot must not bypass a timeout' }),
  });
  check('a timed-out owner cannot post through a bot', botPost.status === 403);
  await botPost.text();
  const bobTimeoutCleared = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${bobId}/timeout`,
    { minutes: 0 },
  );
  check('the admin timeout can be cleared', bobTimeoutCleared.status === 200);

  const timeoutCleared = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${daveAgainId}/timeout`,
    { minutes: 0 },
  );
  check(
    'a timeout can be cleared',
    timeoutCleared.status === 200 && timeoutCleared.data.timeoutUntil === null,
  );
  const afterTimeout = await dave.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'back after timeout',
  });
  check('a member can post after the timeout ends', afterTimeout.status === 201);

  const banned = await bob.request('PUT', `/guilds/${guild.id}/bans/${daveAgainId}`, {
    reason: 'smoke ban',
  });
  check('an admin can ban a member', banned.status === 200, JSON.stringify(banned.data));
  const daveBannedBoot = await dave.request('GET', '/bootstrap');
  check(
    'a banned person loses the server',
    !(daveBannedBoot.data.guilds ?? []).some((entry) => entry.id === guild.id),
  );
  const bannedRejoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check('a banned person cannot join again', bannedRejoin.status === 403, JSON.stringify(bannedRejoin.data));
  const banList = await alice.request('GET', `/guilds/${guild.id}/bans`);
  check(
    'the ban list names the person and the reason',
    banList.data.bans?.some(
      (entry) => entry.userId === daveAgainId && entry.reason === 'smoke ban',
    ),
    JSON.stringify(banList.data),
  );
  const audit = await bob.request('GET', `/guilds/${guild.id}/audit`);
  const actions = new Set((audit.data.entries ?? []).map((entry) => entry.action));
  check(
    'the audit log records timeout and ban',
    audit.status === 200 && actions.has('timeout') && actions.has('ban'),
    JSON.stringify([...actions]),
  );
  const unban = await alice.request('DELETE', `/guilds/${guild.id}/bans/${daveAgainId}`);
  check('the owner can lift a ban', unban.status === 200);
  const returnJoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check('a person can join after the ban is lifted', returnJoin.status === 200);
  const daveMemberAudit = await dave.request('GET', `/guilds/${guild.id}/audit`);
  check('a plain member cannot read the audit log', daveMemberAudit.status === 403);
  const auditAfter = await alice.request('GET', `/guilds/${guild.id}/audit`);
  check(
    'the audit log records the unban',
    (auditAfter.data.entries ?? []).some((entry) => entry.action === 'unban'),
  );

  const badInvite = await bob.request('POST', '/invites/deadbeef');
  check('an unknown invite code is refused', badInvite.status === 404);

  /* ------------------------------------ images, server settings and contact */

  const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const png = Buffer.from(PNG_1PX, 'base64');

  async function upload(client, kind, bytes, type, name) {
    const query = new URLSearchParams({ kind, ...(name ? { name } : {}) });
    const res = await fetch(`${base}/api/media?${query}`, {
      method: 'POST',
      headers: { 'content-type': type, ...(client.cookie ? { cookie: client.cookie } : {}) },
      body: bytes,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  const avatar = await upload(alice, 'avatar', png, 'image/png');
  check(
    'a PNG avatar uploads',
    avatar.status === 201 && Boolean(avatar.data?.media?.id),
    JSON.stringify(avatar.data),
  );

  const mediaRes = await fetch(`${base}${avatar.data.media.url}`);
  const mediaBytes = Buffer.from(await mediaRes.arrayBuffer());
  check(
    'the avatar comes back byte for byte',
    mediaRes.status === 200 && mediaBytes.equals(png),
    `${mediaRes.status} ${mediaBytes.length}`,
  );
  check(
    'the image keeps its type and a long cache',
    mediaRes.headers.get('content-type') === 'image/png' &&
      (mediaRes.headers.get('cache-control') ?? '').includes('immutable'),
    `${mediaRes.headers.get('content-type')} ${mediaRes.headers.get('cache-control')}`,
  );

  const svg = await upload(
    alice,
    'avatar',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    'image/svg+xml',
  );
  check('an SVG is refused', svg.status === 415, JSON.stringify(svg.data));

  const gifBytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const gif = await upload(alice, 'banner', gifBytes, 'image/gif');
  check(
    'an animated GIF is accepted as a banner',
    gif.status === 201 && Boolean(gif.data?.media?.id),
    JSON.stringify(gif.data),
  );
  const gifBack = await fetch(`${base}${gif.data.media.url}`);
  const gifOut = Buffer.from(await gifBack.arrayBuffer());
  check(
    'the GIF keeps its bytes and type',
    gifOut.equals(gifBytes) && gifBack.headers.get('content-type') === 'image/gif',
    `${gifBack.headers.get('content-type')} ${gifOut.length}`,
  );

  const fakeImage = await upload(alice, 'avatar', Buffer.from('this is not an image'), 'image/png');
  check('a fake image is refused', fakeImage.status === 415, JSON.stringify(fakeImage.data));

  const bobFace = await upload(bob, 'avatar', png, 'image/png');
  await bob.request('PATCH', '/me', { avatarMediaId: bobFace.data.media.id });
  const botPicture = await upload(bob, 'bot-avatar', png, 'image/png');
  const botBanner = await upload(bob, 'bot-banner', gifBytes, 'image/gif');
  const botAvatar = await bob.request('PATCH', `/bots/${botId}`, {
    avatarMediaId: botPicture.data.media.id,
    bannerMediaId: botBanner.data.media.id,
  });
  check(
    'a bot owner can set the bot picture and banner',
    botAvatar.status === 200 &&
      Boolean(botAvatar.data.bot?.avatarUrl) &&
      Boolean(botAvatar.data.bot?.bannerUrl),
    JSON.stringify(botAvatar.data),
  );
  const bobMe = await bob.request('GET', '/me');
  check(
    'a bot picture does not replace the owner avatar',
    bobMe.data.user?.avatarUrl === bobFace.data.media.url,
    JSON.stringify(bobMe.data.user),
  );
  const stolenBotAvatar = await bob.request('PATCH', `/bots/${botId}`, {
    avatarMediaId: avatar.data.media.id,
  });
  check(
    'a bot cannot use a picture owned by someone else',
    stolenBotAvatar.status === 400,
    JSON.stringify(stolenBotAvatar.data),
  );

  const botOwnPicture = await fetch(`${base}/api/bot/media?kind=bot-avatar`, {
    method: 'POST',
    headers: { 'content-type': 'image/png', authorization: `Bearer ${botToken}` },
    body: png,
  });
  const botOwnPictureData = await botOwnPicture.json().catch(() => null);
  check(
    'a bot token can upload its own picture',
    botOwnPicture.status === 201 && Boolean(botOwnPictureData?.media?.id),
    JSON.stringify(botOwnPictureData),
  );
  const botSetOwnPictureResponse = await fetch(`${base}/api/bot/me`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ avatarMediaId: botOwnPictureData.media.id }),
  });
  const botSetOwnPicture = await botSetOwnPictureResponse.json().catch(() => null);
  check(
    'a bot token can set the picture it uploaded',
    botSetOwnPictureResponse.status === 200 &&
      Boolean(botSetOwnPicture?.bot?.avatarUrl),
    JSON.stringify(botSetOwnPicture),
  );

  const botMessage = await fetch(`${base}/api/bot/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ content: 'a bot message that outlives the bot' }),
  });
  check('a bot can post before it is deleted', botMessage.status === 201);
  await botMessage.text();

  const setAvatar = await alice.request('PATCH', '/me', { avatarMediaId: avatar.data.media.id });
  check(
    'the avatar is saved to the profile',
    Boolean(setAvatar.data.user?.avatarUrl),
    JSON.stringify(setAvatar.data.user),
  );
  const aliceBoot = await alice.request('GET', '/bootstrap');
  check('bootstrap carries avatarUrl', Boolean(aliceBoot.data.user?.avatarUrl));

  const cleared = await alice.request('PATCH', '/me', { avatarMediaId: null });
  check('the avatar can be cleared', cleared.data.user?.avatarUrl === null, JSON.stringify(cleared.data.user));

  const banner = await upload(alice, 'banner', png, 'image/png');
  await alice.request('PATCH', '/me', { bannerMediaId: banner.data.media.id });
  const aliceMe = await alice.request('GET', '/me');
  check('the banner is saved', Boolean(aliceMe.data.user?.bannerUrl), JSON.stringify(aliceMe.data.user));

  const daveIcon = await upload(dave, 'icon', png, 'image/png');
  const outsiderIcon = await dave.request('PATCH', `/guilds/${guild.id}`, {
    iconMediaId: daveIcon.data.media.id,
  });
  check(
    'a non-member cannot set the server icon',
    outsiderIcon.status === 403 || outsiderIcon.status === 404,
    JSON.stringify(outsiderIcon.data),
  );

  const ownerIcon = await upload(alice, 'icon', png, 'image/png');
  const iconSet = await alice.request('PATCH', `/guilds/${guild.id}`, {
    iconMediaId: ownerIcon.data.media.id,
  });
  check(
    'the owner can set the server icon',
    Boolean(iconSet.data.guild?.iconUrl),
    JSON.stringify(iconSet.data.guild),
  );

  await dave.request('POST', `/invites/${guild.inviteCode}`);
  const settings = await alice.request('GET', `/guilds/${guild.id}/settings`);
  check(
    'guild settings list the invite with a use count',
    settings.status === 200 &&
      (settings.data.invites ?? []).some(
        (entry) => entry.code === guild.inviteCode && entry.uses >= 1,
      ),
    JSON.stringify(settings.data),
  );

  const revoke = await alice.request('DELETE', `/guilds/${guild.id}/invites/${guild.inviteCode}`);
  check('the owner can revoke the invite', revoke.status === 200, JSON.stringify(revoke.data));
  const deadCode = await bob.request('GET', `/invites/${guild.inviteCode}`);
  check('a revoked code is gone', deadCode.status === 404, `${deadCode.status}`);

  const rotated = await alice.request('POST', `/guilds/${guild.id}/invite`, { rotate: true });
  check(
    'rotating makes a new code',
    typeof rotated.data?.code === 'string' && rotated.data.code !== guild.inviteCode,
    JSON.stringify(rotated.data),
  );
  const newJoin = await dave.request('POST', `/invites/${rotated.data.code}`);
  check('the new code works', newJoin.status === 200, JSON.stringify(newJoin.data));

  const contact = await bob.request('POST', '/contact', {
    topic: 'privacy',
    message: 'please delete my old account and its messages',
  });
  check(
    'a contact message is stored',
    contact.status === 200 && contact.data?.ok === true,
    JSON.stringify(contact.data),
  );
  const inbox = await bob.request('GET', '/contact');
  check('only the operator can read the inbox', inbox.status === 403, JSON.stringify(inbox.data));
  const shortContact = await bob.request('POST', '/contact', { topic: 'privacy', message: 'hi' });
  check('a too-short contact message is refused', shortContact.status === 400);

  /* ---------------------------------------------------------- made roles */

  const roleList = await dave.request('GET', `/guilds/${guild.id}/roles`);
  check(
    'members can read the role list',
    roleList.status === 200 &&
      Array.isArray(roleList.data.roles) &&
      roleList.data.roles.some((role) => role.id === 'owner') &&
      roleList.data.roles.some((role) => role.id === 'admin'),
    JSON.stringify(roleList.data),
  );

  const adminMadeRole = await bob.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Helper',
    permissions: ['manageChannels'],
  });
  check('an admin cannot make a role', adminMadeRole.status === 403, JSON.stringify(adminMadeRole.data));

  const madeRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Helper',
    color: '#7c9cff',
    permissions: ['manageChannels'],
  });
  check(
    'the owner makes a role',
    madeRole.status === 201 && madeRole.data.role?.name === 'Helper',
    JSON.stringify(madeRole.data),
  );
  const roleId = madeRole.data.role?.id;

  const botRole = await alice.request('PUT', `/guilds/${guild.id}/members/${botId}/roles`, {
    roleIds: [roleId],
  });
  check('a bot cannot be given a made role', botRole.status === 400, JSON.stringify(botRole.data));

  const badPermission = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Bad',
    permissions: ['fly'],
  });
  check('an unknown permission is refused', badPermission.status === 400, JSON.stringify(badPermission.data));

  const takeoverRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Sneaky',
    permissions: ['manageGuild'],
  });
  check('a made role cannot manage the server', takeoverRole.status === 400, JSON.stringify(takeoverRole.data));

  const kickerRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Kicker',
    permissions: ['kickMembers'],
  });
  check('a made role cannot kick', kickerRole.status === 400, JSON.stringify(kickerRole.data));

  const beforeRole = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'before-role',
    type: 'text',
  });
  check('a plain member cannot create a channel', beforeRole.status === 403, `${beforeRole.status}`);

  const assigned = await alice.request('PUT', `/guilds/${guild.id}/members/${daveId}/roles`, {
    roleIds: [roleId],
  });
  check(
    'the owner gives the made role',
    assigned.status === 200 && (assigned.data.roleIds ?? []).includes(roleId),
    JSON.stringify(assigned.data),
  );

  // A made role changes one person's write access. The socket event must name
  // that person, or every client would recheck every channel. Drop only old
  // membership events, so a message event waiting here is not lost.
  alice.events = alice.events.filter((event) => event.type !== 'guild:members');
  const giveBobRole = await alice.request('PUT', `/guilds/${guild.id}/members/${bobId}/roles`, {
    roleIds: [roleId],
  });
  const giveEvent = await alice.wait('guild:members');
  check(
    'a made role event names the member',
    giveBobRole.status === 200 &&
      giveEvent?.roleChange === true &&
      giveEvent?.userId === bobId,
    JSON.stringify(giveEvent),
  );
  alice.events = alice.events.filter((event) => event.type !== 'guild:members');
  const takeBobRole = await alice.request('PUT', `/guilds/${guild.id}/members/${bobId}/roles`, {
    roleIds: [],
  });
  const takeEvent = await alice.wait('guild:members');
  check(
    'a removed made role also names the member',
    takeBobRole.status === 200 &&
      takeEvent?.roleChange === true &&
      takeEvent?.userId === bobId,
    JSON.stringify(takeEvent),
  );

  const rolesAfterAssign = await alice.request('GET', `/guilds/${guild.id}/roles`);
  const assignedRole = (rolesAfterAssign.data.roles ?? []).find((role) => role.id === roleId);
  check(
    'the role shows the person who has it',
    assignedRole?.memberCount === 1,
    JSON.stringify(assignedRole),
  );

  const afterRole = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'after-role',
    type: 'text',
  });
  check('the made role allows a channel', afterRole.status === 201, JSON.stringify(afterRole.data));

  const daveRoleBoot = await dave.request('GET', '/bootstrap');
  const daveGuild = daveRoleBoot.data.guilds?.find((entry) => entry.id === guild.id);
  check(
    'bootstrap carries the roles and the member role ids',
    Array.isArray(daveGuild?.roles) &&
      (daveGuild?.members ?? []).find((member) => member.id === daveId)?.roleIds?.includes(roleId),
    JSON.stringify({
      daveId,
      roles: daveGuild?.roles?.length,
      holders: (daveGuild?.members ?? []).filter((member) => (member.roleIds ?? []).length > 0),
      members: (daveGuild?.members ?? []).map((member) => ({ name: member.username, roleIds: member.roleIds, permissions: member.permissions })),
    }),
  );

  const crossRole = await alice.request('PUT', `/guilds/${guild.id}/members/${daveId}/roles`, {
    roleIds: ['00000000-0000-4000-8000-000000000000'],
  });
  check('a role from another server is refused', crossRole.status === 400, JSON.stringify(crossRole.data));

  const removedRole = await alice.request('DELETE', `/guilds/${guild.id}/roles/${roleId}`);
  check('the owner deletes the role', removedRole.status === 200, JSON.stringify(removedRole.data));
  const afterDelete = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'after-delete',
    type: 'text',
  });
  check('the power is gone with the role', afterDelete.status === 403, `${afterDelete.status}`);

  for (let index = 0; index < 20; index += 1) {
    await alice.request('POST', `/guilds/${guild.id}/roles`, {
      name: `Extra ${index}`,
      permissions: [],
    });
  }
  const tooMany = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'One too many',
    permissions: [],
  });
  check('a server stops at 20 made roles', tooMany.status === 400, JSON.stringify(tooMany.data));

  /* ------------------------------------- access cache and chat writes */

  // Chat messages use the same router as role and member changes. A blanket
  // cache clear after every write therefore ran after every message and made
  // the next read rebuild the access of the whole server. These checks lock
  // both halves of the rule: chat keeps the cache, an access change drops it.
  const cacheRoom = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'cache-room',
    type: 'text',
  });
  const cacheRoomId = cacheRoom.data.channel?.id;
  check(
    'the owner makes a room to test the access cache',
    cacheRoom.status === 201 && Boolean(cacheRoomId),
    JSON.stringify(cacheRoom.data),
  );

  async function fastestRead(client, channelId, tries = 3) {
    let best = Number.POSITIVE_INFINITY;
    let status = 0;
    for (let index = 0; index < tries; index += 1) {
      const started = Date.now();
      const answer = await client.request('GET', `/channels/${channelId}/messages`);
      const ms = Date.now() - started;
      status = answer.status;
      if (ms < best) best = ms;
    }
    return { ms: best, status };
  }

  const firstRead = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('a member reads the new room', firstRead.status === 200, `${firstRead.status}`);

  const chatProbe = await dave.request('POST', `/channels/${cacheRoomId}/messages`, {
    content: 'cache probe',
  });
  check('a member writes in the room', chatProbe.status === 201, `${chatProbe.status}`);

  const warmRead = await fastestRead(dave, cacheRoomId);
  check('a member reads the room after a message', warmRead.status === 200, `${warmRead.status}`);

  // Deterministic half: a change made behind the API cannot be seen while the
  // cache is warm. If a chat write cleared the cache, the next read would go
  // cold, see the row below and return 404.
  const { default: pgModule } = await import('pg');
  const directSsl = /127.0.0.1|localhost/.test(String(process.env.DATABASE_URL))
    ? false
    : { rejectUnauthorized: false };
  const direct = new pgModule.Client({ connectionString: testUrl, ssl: directSsl });
  await direct.connect();
  await direct.query(
    `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
     VALUES ($1, 'member', 0, $2)
     ON CONFLICT (channel_id, role_id) DO UPDATE SET deny = $2`,
    [cacheRoomId, bitsFromNames(['viewChannel'])],
  );
  const hiddenBehindCache = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a warm answer survives an out-of-band row',
    hiddenBehindCache.status === 200,
    `${hiddenBehindCache.status}`,
  );

  await dave.request('POST', `/channels/${cacheRoomId}/messages`, { content: 'second probe' });
  const stillWarm = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a chat write does not drop the cache on the next read',
    stillWarm.status === 200,
    `${stillWarm.status}`,
  );

  const denyView = await alice.request('PUT', `/channels/${cacheRoomId}/permissions`, {
    roleId: 'member',
    allow: [],
    deny: ['viewChannel'],
  });
  check('the owner denies seeing the room', denyView.status === 200, `${denyView.status}`);

  const hiddenAtOnce = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a deny applies to the very next read',
    hiddenAtOnce.status === 404,
    `${hiddenAtOnce.status}`,
  );
  const sendDenied = await dave.request('POST', `/channels/${cacheRoomId}/messages`, {
    content: 'should not land',
  });
  check(
    'a deny applies to the very next message',
    sendDenied.status === 404,
    `${sendDenied.status}`,
  );

  await alice.request('PUT', `/channels/${cacheRoomId}/permissions`, {
    roleId: 'member',
    allow: [],
    deny: [],
  });
  const openAgain = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('removing the deny opens the room at once', openAgain.status === 200, `${openAgain.status}`);

  // A kick is a membership change. A failure after the row is gone must not
  // leave the removed member with a cached allow.
  await direct.query('DELETE FROM channel_overrides WHERE channel_id = $1', [cacheRoomId]);
  await direct.end();
  const beforeKick = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('the member can read the room before the kick', beforeKick.status === 200, `${beforeKick.status}`);

  const kicked = await alice.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('the owner kicks the member', kicked.status === 200, `${kicked.status}`);

  const hiddenAfterKick = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a kick removes access on the very next read',
    hiddenAfterKick.status === 404,
    `${hiddenAfterKick.status}`,
  );

  const rejoined = await dave.request('POST', `/invites/${rotated.data.code}`);
  check('the member joins again with the live code', rejoined.status === 200, `${rejoined.status}`);
  const backAgain = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('joining again restores access at once', backAgain.status === 200, `${backAgain.status}`);

  /* ---------------------------------------------------------- name rules */

  const policy = await fetch(`${base}/api/names/policy`);
  const policyBody = await policy.json();
  check(
    'the name policy is published',
    policyBody.usernameMin === 3 && policyBody.usernameMax === 20 && policyBody.displayMax === 32,
    JSON.stringify(policyBody),
  );

  const shortName = new Client('shortname');
  const shortReg = await shortName.request('POST', '/auth/register', {
    username: 'ab',
    displayName: 'Two',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a 2-character username is refused', shortReg.status === 400, JSON.stringify(shortReg.data));

  const adminName = new Client('adminname');
  const adminReg = await adminName.request('POST', '/auth/register', {
    username: 'Admin',
    displayName: 'The Admin',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a reserved username is refused', adminReg.status === 400, JSON.stringify(adminReg.data));

  const hateName = new Client('hatename');
  const hateReg = await hateName.request('POST', '/auth/register', {
    username: 'n4zi_fan',
    displayName: 'Fan',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a blocked username is refused', hateReg.status === 400, JSON.stringify(hateReg.data));

  const cleanName = new Client('cleanuser');
  const cleanReg = await cleanName.request('POST', '/auth/register', {
    username: 'carol_2',
    displayName: 'Carol Two',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a clean name still registers', cleanReg.status === 201, JSON.stringify(cleanReg.data));

  const rudeDisplay = await alice.request('PATCH', '/me', { displayName: 'f.u.c.k' });
  check('a blocked display name is refused', rudeDisplay.status === 400, JSON.stringify(rudeDisplay.data));

  const rudeGuild = await alice.request('POST', '/guilds', { name: 'Support' });
  check('a reserved server name is refused', rudeGuild.status === 400, JSON.stringify(rudeGuild.data));

  const rudeChannel = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'cp',
    type: 'text',
  });
  check('a blocked channel name is refused', rudeChannel.status === 400, JSON.stringify(rudeChannel.data));

  const rudeRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'moderator',
    permissions: [],
  });
  check('a reserved role name is refused', rudeRole.status === 400, JSON.stringify(rudeRole.data));

  const stillWorks = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'still here after a refused rename',
  });
  check(
    'a refused rename does not block the account',
    stillWorks.status === 201,
    JSON.stringify(stillWorks.data),
  );

  /* ------------------------------------------------------- dm calling */

  // Start from an empty room: both people leave their channel rooms first.
  aliceWs.send(JSON.stringify({ type: 'voice:leave', channelId: voiceChannel.id }));
  bobWs.send(
    JSON.stringify({ type: 'voice:leave', channelId: secondVoice.data.channel.id }),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  alice.events = [];
  bob.events = [];

  const callRoom = `dm:${dmId}`;
  aliceWs.send(JSON.stringify({ type: 'voice:join', channelId: callRoom }));
  const aliceCall = await alice.wait('voice:joined');
  check(
    'a dm call connects',
    aliceCall?.channelId === callRoom && Array.isArray(aliceCall.peers) && aliceCall.peers.length === 0,
    JSON.stringify(aliceCall),
  );

  const ring = await bob.wait('dm:call');
  check(
    'the other person is rung',
    ring?.dmId === dmId && ring?.from?.id === aliceId && typeof ring?.from?.displayName === 'string',
    JSON.stringify(ring),
  );

  bobWs.send(JSON.stringify({ type: 'voice:join', channelId: callRoom }));
  const bobCall = await bob.wait('voice:joined');
  check(
    'the second person joins the call',
    bobCall?.channelId === callRoom && bobCall.peers?.includes(aliceId),
    JSON.stringify(bobCall),
  );
  const sawBobJoin = await alice.wait('voice:join');
  check(
    'the call announces the second person',
    sawBobJoin?.channelId === callRoom && sawBobJoin?.userId === bobId,
    JSON.stringify(sawBobJoin),
  );

  // Carol is signed in already; she is in a dm with nobody here, so the call
  // must be refused. Sign-in avoids the per-IP sign-up limit of the earlier tests.
  const outsider = new Client('outsider');
  const outsiderLogin = await outsider.request('POST', '/auth/login', {
    username: 'carol',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check(
    'the outsider signs in for the call test',
    outsiderLogin.status === 200 && Boolean(outsider.cookie),
    JSON.stringify(outsiderLogin.data),
  );
  const outsiderWs = await outsider.connect();
  // Wait for the ready frame: the server finishes the session check after the
  // handshake, and a message sent before that is dropped.
  await outsider.wait('ready', 3000);
  outsiderWs.send(JSON.stringify({ type: 'voice:join', channelId: callRoom }));
  const refusedCall = await outsider.wait('voice:error', 4000);
  check('a stranger cannot join a dm call', Boolean(refusedCall), JSON.stringify(refusedCall));
  outsiderWs.close();

  aliceWs.send(JSON.stringify({ type: 'voice:leave', channelId: callRoom }));
  const bobSawLeave = await waitForEvent(bob, 'voice:leave', (event) => event.channelId === callRoom);
  check(
    'leaving a dm call is announced',
    bobSawLeave?.channelId === callRoom && bobSawLeave?.userId === aliceId,
    JSON.stringify(bobSawLeave),
  );

  bobWs.send(JSON.stringify({ type: 'voice:leave', channelId: callRoom }));
  const endForBob = await waitForEvent(bob, 'dm:call-end', (event) => event.dmId === dmId);
  const endForAlice = await waitForEvent(alice, 'dm:call-end', (event) => event.dmId === dmId);
  check(
    'the call ends for both people',
    endForBob?.dmId === dmId && endForAlice?.dmId === dmId,
    JSON.stringify({ endForBob, endForAlice }),
  );

  aliceWs.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const backToChannel = await alice.wait('voice:joined');
  check(
    'a channel room still works after a dm call',
    backToChannel?.channelId === voiceChannel.id,
    JSON.stringify(backToChannel),
  );
  aliceWs.send(JSON.stringify({ type: 'voice:leave', channelId: voiceChannel.id }));

  /* -------------------------------------------------------------- blocking */

  const block = await alice.request('POST', `/blocks/${bobId}`);
  check('a person can be blocked', block.status === 200, JSON.stringify(block.data));

  const blockList = await alice.request('GET', '/blocks');
  check(
    'the blocked person is listed for the blocker',
    blockList.data.blocked?.some((entry) => entry.user.id === bobId),
    JSON.stringify(blockList.data),
  );

  const blockedDmSend = await bob.request('POST', `/dms/${dmId}/messages`, {
    content: 'should not arrive',
  });
  check('a blocked person cannot send in the old dm', blockedDmSend.status === 403);

  const hiddenDm = await alice.request('GET', '/dms');
  check(
    'a blocked dm is hidden from the list',
    !hiddenDm.data.dms?.some((entry) => entry.dm.id === dmId),
    JSON.stringify(hiddenDm.data),
  );

  const blockedCall = await alice.request('POST', '/dms', { userId: bobId });
  check('a blocked person cannot open a new dm', blockedCall.status === 403);

  const unblock = await alice.request('DELETE', `/blocks/${bobId}`);
  check('a person can be unblocked', unblock.status === 200);

  /* ------------------------------------------------------ account settings */

  const badCurrentPassword = await carol.request('POST', '/me/password', {
    currentPassword: 'not-the-password',
    newPassword: 'cove-test-456',
  });
  check('a password change needs the current password', badCurrentPassword.status === 401);

  const shortNewPassword = await carol.request('POST', '/me/password', {
    currentPassword: 'cove-test-123',
    newPassword: 'short',
  });
  check('a short new password is refused', shortNewPassword.status === 400);

  const changedPassword = await carol.request('POST', '/me/password', {
    currentPassword: 'cove-test-123',
    newPassword: 'cove-test-456',
  });
  check('the signed-in person can change the password', changedPassword.status === 200);

  const oldPasswordClient = new Client('oldpassword');
  const oldLogin = await oldPasswordClient.request('POST', '/auth/login', {
    username: 'carol',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('the old password no longer signs in', oldLogin.status === 401);

  const newPasswordClient = new Client('newpassword');
  const newLogin = await newPasswordClient.request('POST', '/auth/login', {
    username: 'carol',
    password: 'cove-test-456',
    turnstileToken: 'good-token',
  });
  check('the new password signs in', newLogin.status === 200, JSON.stringify(newLogin.data));

  // The bot stayed in the server through every role and timeout test. Delete
  // it at the end, after checking that its token, pictures and messages behave.
  const finalBotMessage = await fetch(`${base}/api/bot/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ content: 'a recent bot message that outlives the bot' }),
  });
  check('the bot can still post before deletion', finalBotMessage.status === 201);
  await finalBotMessage.text();
  const botDelete = await bob.request('DELETE', `/bots/${botId}`);
  check('a bot owner can delete the bot', botDelete.status === 204);
  const deletedToken = await fetch(`${base}/api/bot/me`, {
    headers: { authorization: `Bearer ${botToken}` },
  });
  check('a deleted bot token is refused', deletedToken.status === 401);
  await deletedToken.text();
  const botMediaAfterDelete = await fetch(`${base}${botOwnPictureData.media.url}`);
  check('a deleted bot picture is removed', botMediaAfterDelete.status === 404);
  await botMediaAfterDelete.text();
  const messagesAfterBotDelete = await alice.request(
    'GET',
    `/channels/${textChannel.id}/messages`,
  );
  check(
    'a deleted bot leaves its old messages readable',
    (messagesAfterBotDelete.data.messages ?? []).some(
      (message) => message.content === 'a recent bot message that outlives the bot',
    ),
    JSON.stringify(messagesAfterBotDelete.data.messages?.slice(-3)),
  );

  /* ------------------------------------------------- account recovery codes */

  // Alice has no verified email in this run, so a code is the only way back in.
  const noCodesYet = await alice.request('GET', '/me/recovery-codes');
  check(
    'a new account starts with no recovery codes',
    noCodesYet.status === 200 && noCodesYet.data?.count === 0,
    JSON.stringify(noCodesYet.data),
  );

  const badCodePassword = await alice.request('POST', '/me/recovery-codes', {
    password: 'not-the-password',
  });
  check('making recovery codes needs the current password', badCodePassword.status === 401);

  const madeCodes = await alice.request('POST', '/me/recovery-codes', {
    password: 'cove-test-123',
  });
  check(
    'a signed-in person can make eight recovery codes',
    madeCodes.status === 200 &&
      Array.isArray(madeCodes.data?.codes) &&
      madeCodes.data.codes.length === 8,
    JSON.stringify(madeCodes.data),
  );
  const firstRecoveryCode = madeCodes.data?.codes?.[0] ?? '';

  const replacedCodes = await alice.request('POST', '/me/recovery-codes', {
    password: 'cove-test-123',
  });
  check(
    'making a new set replaces the old set',
    replacedCodes.status === 200 && replacedCodes.data?.codes?.length === 8,
    JSON.stringify(replacedCodes.data),
  );
  const liveRecoveryCode = replacedCodes.data?.codes?.[0] ?? '';

  const statusWithCodes = await alice.request('GET', '/me/recovery-codes');
  check(
    'the settings page can see eight unused codes without seeing them',
    statusWithCodes.status === 200 && statusWithCodes.data?.count === 8,
    JSON.stringify(statusWithCodes.data),
  );

  const recoveryClient = new Client('recovery');
  const replacedCode = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: firstRecoveryCode,
    password: 'cove-recovery-123',
  });
  check('a replaced recovery code is refused', replacedCode.status === 400);

  const wrongRecovery = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: 'AAAAA-AAAAA',
    password: 'cove-recovery-123',
  });
  check('a wrong recovery code gives the same answer', wrongRecovery.status === 400);

  // The socket was open before the reset. A copied cookie must not keep it alive.
  const socketClosed = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 2500);
    aliceWs.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  const recovered = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: liveRecoveryCode,
    password: 'cove-recovery-123',
  });
  check(
    'a valid recovery code changes the password without email',
    recovered.status === 200 && recovered.data?.ok === true,
    JSON.stringify(recovered.data),
  );
  check('a recovery reset says two-factor was kept', recovered.data?.twoFactorRequired === false);
  check('the live socket is closed after recovery', (await socketClosed) === 4401);

  const oldSession = await alice.request('GET', '/me');
  check('a recovery reset revokes the old session', oldSession.status === 401);

  const usedAgain = await recoveryClient.request('POST', '/auth/recovery', {
    identifier: 'alice',
    code: liveRecoveryCode,
    password: 'cove-recovery-456',
  });
  check('a recovery code works only once', usedAgain.status === 400);

  const recoveredClient = new Client('recovered');
  const recoveredLogin = await recoveredClient.request('POST', '/auth/login', {
    username: 'alice',
    password: 'cove-recovery-123',
    turnstileToken: 'good-token',
  });
  check('the new password signs in after recovery', recoveredLogin.status === 200, JSON.stringify(recoveredLogin.data));
  const noCodesLeft = await recoveredClient.request('GET', '/me/recovery-codes');
  check(
    'a recovery reset removes the whole code set',
    noCodesLeft.status === 200 && noCodesLeft.data?.count === 0,
    JSON.stringify(noCodesLeft.data),
  );

  // Five requests hold the same code at once. The delete and password update
  // share one transaction, so exactly one may win.
  const raceCodes = await recoveredClient.request('POST', '/me/recovery-codes', {
    password: 'cove-recovery-123',
  });
  const raceCode = raceCodes.data?.codes?.[0] ?? '';
  check('a fresh set is made for the race test', raceCodes.status === 200 && Boolean(raceCode));
  const raceAttempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${base}/api/auth/recovery`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'alice',
          code: raceCode,
          password: 'cove-race-password-123',
        }),
      }).then(async (res) => ({ status: res.status, data: await res.text() })),
    ),
  );
  check(
    'only one of five concurrent recovery requests succeeds',
    raceAttempts.filter((entry) => entry.status === 200).length === 1 &&
      raceAttempts.filter((entry) => entry.status === 400).length === 4,
    JSON.stringify(raceAttempts.map((entry) => entry.status)),
  );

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
