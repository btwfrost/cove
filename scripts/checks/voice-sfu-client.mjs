// Focused live check for the React web client's optional LiveKit SFU mode.
//
// Run against a local LiveKit server and Postgres:
//   SFU_URL=http://127.0.0.1:7880 SFU_API_KEY=devkey \
//   SFU_API_SECRET=0123456789abcdef0123456789abcdef \
//   DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres \
//   node scripts/checks/voice-sfu-client.mjs
//
// The script starts its own throwaway server and database, opens two browsers
// with a synthetic microphone tone, joins one server voice room, and checks:
// - both clients get a token, load /livekit-client.js, show the SFU chip, and
//   receive audible audio through LiveKit while the mesh audio line is silent;
// - camera and screen share still travel over the mesh peer connection;
// - with SFU token requests answered 503, both clients fall back to mesh audio
//   and the SFU chip stays hidden.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { chromium } from 'playwright';
import pg from 'pg';
import WebSocket from 'ws';
import { freePort } from './free-port.mjs';

const BASE_DB = process.env.DATABASE_URL;
const SFU_URL = String(process.env.SFU_URL ?? '').trim();
const SFU_API_KEY = String(process.env.SFU_API_KEY ?? '').trim();
const SFU_API_SECRET = String(process.env.SFU_API_SECRET ?? '').trim();
if (!BASE_DB || !SFU_URL || !SFU_API_KEY || !SFU_API_SECRET) {
  console.error(
    'Set DATABASE_URL, SFU_URL, SFU_API_KEY and SFU_API_SECRET to run the live SFU client check.',
  );
  process.exit(2);
}

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const STAMP = `${Date.now().toString(36)}${process.pid.toString(36).slice(-3)}`;
const DB_NAME = `cove_sfu_${STAMP}`;
const PASSWORD = 'Cove-sfu-client-2026';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let BASE = '';

async function adminClient() {
  const url = new URL(BASE_DB);
  const local = /127\.0\.0\.1|localhost/.test(url.hostname);
  const client = new pg.Client({
    connectionString: url.toString(),
    ssl: local ? false : { rejectUnauthorized: true },
  });
  await client.connect();
  return client;
}

async function until(fn, timeout = 20000, step = 200) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch {
      /* the page may be changing */
    }
    await wait(step);
  }
  try {
    return Boolean(await fn());
  } catch {
    return false;
  }
}

async function startServer(port, testUrl) {
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      COVE_PORT: String(port),
      DATABASE_URL: testUrl,
      HOST: '127.0.0.1',
      SITE_ORIGIN: base,
      NODE_ENV: 'test',
      ALLOW_SIGNUP: 'true',
      COVE_EMAIL_DEBUG: '1',
      TRUST_PROXY: 'true',
      COVE_ANALYTICS: 'off',
      OPERATOR_NAME: 'SFU Check',
      SUPPORT_EMAIL: 'support@example.test',
      BREVO_API_KEY: '',
      SFU_URL,
      SFU_API_KEY,
      SFU_API_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (chunk) => (log += String(chunk)));
  server.stderr.on('data', (chunk) => (log += String(chunk)));
  for (let i = 0; i < 150; i += 1) {
    if (server.exitCode !== null) throw new Error(`server exited:\n${log.slice(-800)}`);
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return { server, base, log: () => log };
    } catch {
      /* still booting */
    }
    await wait(100);
  }
  server.kill();
  throw new Error(`server did not start:\n${log.slice(-800)}`);
}

function initScript() {
  window.__sfuTokenCalls = [];
  window.__rtcPeers = [];
  localStorage.setItem('cove.noisegate', 'off');
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const response = await realFetch(input, init);
    if (url.includes('/voice/sfu-token')) {
      window.__sfuTokenCalls.push({ url, status: response.status });
    }
    return response;
  };
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = new Proxy(Native, {
    construct(target, args) {
      const peer = new target(...args);
      const stack = String(new Error().stack ?? '');
      window.__rtcPeers.push({ peer, livekit: stack.includes('livekit-client') });
      return peer;
    },
  });
  if (navigator.mediaDevices) {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (!constraints?.audio || constraints.video) return getUserMedia(constraints);
      const audio = new AudioContext();
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      const destination = audio.createMediaStreamDestination();
      oscillator.frequency.value = 440;
      gain.gain.value = 0.25;
      oscillator.connect(gain).connect(destination);
      oscillator.start();
      await audio.resume();
      return destination.stream;
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const draw = canvas.getContext('2d');
      let tick = 0;
      const timer = setInterval(() => {
        tick += 1;
        draw.fillStyle = tick % 2 === 0 ? '#4752c4' : '#7983f5';
        draw.fillRect(0, 0, canvas.width, canvas.height);
      }, 250);
      const stream = canvas.captureStream(4);
      const track = stream.getVideoTracks()[0];
      track?.addEventListener('ended', () => clearInterval(timer));
      return stream;
    };
  }
}

async function api(context, method, route, data) {
  const response = await context.request.fetch(`${BASE}${route}`, {
    method,
    data,
    headers: { origin: BASE },
    failOnStatusCode: false,
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status(), body };
}

async function makeAccount(browser, name) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.addInitScript(initScript);
  const username = `sfu_${name}_${STAMP.slice(-5)}`;
  const email = `${username}@example.test`;
  const registered = await api(context, 'POST', '/api/auth/register', {
    username,
    displayName: `SFU ${name}`,
    password: PASSWORD,
    email,
  });
  assert.equal(
    registered.status,
    201,
    `register ${username}: ${registered.status} ${JSON.stringify(registered.body)}`,
  );
  if (registered.body?.verify) {
    assert.ok(registered.body.debugCode, 'debug email code is present');
    const verified = await api(context, 'POST', '/api/auth/verify-email', {
      username,
      code: registered.body.debugCode,
    });
    assert.equal(verified.status, 200, `verify ${username}`);
  }
  await api(context, 'POST', '/api/me/onboarding/dismiss');
  const me = await api(context, 'GET', '/api/me');
  assert.equal(me.status, 200);
  const page = await context.newPage();
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  return { context, page, username, user: me.body.user };
}

async function tokenCalls(page) {
  return page.evaluate(() => window.__sfuTokenCalls ?? []);
}

const sfuChip = (page) => page.locator('[title="Call audio goes through the server SFU"]');

async function enterGuild(page) {
  const guildButton = page.getByRole('button', { name: 'SFU Client Lab' });
  if ((await guildButton.count()) > 0) await guildButton.first().click();
  await page.waitForFunction(() => document.body.innerText.includes('Voice Lab'), null, {
    timeout: 20000,
  });
}

async function joinVoice(page, name = 'Voice Lab') {
  await page.getByRole('button', { name: new RegExp(name) }).first().click();
}

async function waitSfuChip(page, expected = true) {
  return until(async () => {
    if (expected) return sfuChip(page).first().isVisible().catch(() => false);
    return (await sfuChip(page).count()) === 0;
  }, 20000);
}

async function waitConnected(page) {
  const ok = await until(
    async () =>
      (await page.getByRole('button', { name: 'Leave', exact: true }).count()) > 0 ||
      (await page.locator('button[title="Disconnect"]').count()) > 0,
    20000,
  );
  assert.ok(ok, 'the browser joined the voice room');
}

async function audioSnapshot(page) {
  return page.evaluate(async () => {
    const players = [...document.querySelectorAll('audio')].filter(
      (element) =>
        element.srcObject instanceof MediaStream &&
        element.srcObject.getAudioTracks().some((track) => track.readyState === 'live'),
    );
    const peerStats = [];
    for (const item of window.__rtcPeers ?? []) {
      const peer = item.peer ?? item;
      try {
        const stats = await peer.getStats();
        let inboundAudio = 0;
        let outboundAudio = 0;
        let inboundVideo = 0;
        let outboundVideo = 0;
        for (const entry of stats.values()) {
          if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
            inboundAudio += entry.packetsReceived ?? 0;
          }
          if (entry.type === 'outbound-rtp' && entry.kind === 'audio') {
            outboundAudio += entry.packetsSent ?? 0;
          }
          if (entry.type === 'inbound-rtp' && entry.kind === 'video') {
            inboundVideo += entry.packetsReceived ?? 0;
          }
          if (entry.type === 'outbound-rtp' && entry.kind === 'video') {
            outboundVideo += entry.packetsSent ?? 0;
          }
        }
        peerStats.push({
          livekit: Boolean(item.livekit),
          state: peer.connectionState,
          inboundAudio,
          outboundAudio,
          inboundVideo,
          outboundVideo,
        });
      } catch {
        /* a closed peer */
      }
    }
    return {
      players: players.length,
      livekitLoaded: Boolean(window.LivekitClient?.Room),
      tokenCalls: window.__sfuTokenCalls ?? [],
      peerStats,
    };
  });
}

async function sampleAudible(page, timeout = 20000) {
  let sample = null;
  const ok = await until(async () => {
    sample = await page.evaluate(async () => {
      const player = [...document.querySelectorAll('audio')].find(
        (element) =>
          element.srcObject instanceof MediaStream &&
          element.srcObject.getAudioTracks().some((track) => track.readyState === 'live'),
      );
      if (!player) return { present: false, rms: 0 };
      const audio = new AudioContext();
      const source = audio.createMediaStreamSource(player.srcObject);
      const analyser = audio.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      await audio.resume();
      const samples = new Float32Array(analyser.fftSize);
      let sum = 0;
      for (let i = 0; i < 12; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        analyser.getFloatTimeDomainData(samples);
        if (i >= 4) {
          sum += Math.sqrt(
            samples.reduce((total, value) => total + value * value, 0) / samples.length,
          );
        }
      }
      source.disconnect();
      await audio.close();
      return { present: true, rms: sum / 8, muted: player.muted };
    });
    return sample.present && sample.rms > 0.01;
  }, timeout, 300);
  return { ok, sample };
}

const admin = await adminClient();
let server = null;
let serverLog = () => '';
let browser = null;
let failed = false;
const notes = [];
function note(ok, label, detail = '') {
  if (!ok) failed = true;
  notes.push(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  console.log(notes.at(-1));
}

try {
  await admin.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB_NAME}"`);
  const testUrl = new URL(BASE_DB);
  testUrl.pathname = `/${DB_NAME}`;
  const port = await freePort();
  const started = await startServer(port, testUrl.toString());
  server = started.server;
  serverLog = started.log;
  BASE = started.base;

  // Browser pages carry the SFU origin; API answers keep the base CSP so they
  // match the Rust server's API headers.
  const pageHtml = await fetch(`${BASE}/app`);
  const pageCsp = pageHtml.headers.get('content-security-policy') ?? '';
  const apiCsp =
    (await fetch(`${BASE}/api/config`)).headers.get('content-security-policy') ?? '';
  const sfuOrigin = new URL(SFU_URL).origin;
  note(pageCsp.includes(sfuOrigin), 'browser CSP allows the SFU origin', sfuOrigin);
  note(!apiCsp.includes(sfuOrigin), 'API CSP stays on the base policy');

  browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      // Local LiveKit runs in Docker; host candidates let the browser reach it
      // without a hairpin path through the public address.
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });
  const owner = await makeAccount(browser, 'owner');
  const member = await makeAccount(browser, 'member');
  const measurePeers = async (page, duration = 1200) =>
    page.evaluate(async (ms) => {
      const totals = async (peer) => {
        try {
          const stats = await peer.getStats();
          let inboundAudio = 0;
          let outboundAudio = 0;
          let inboundVideo = 0;
          let outboundVideo = 0;
          for (const entry of stats.values()) {
            if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
              inboundAudio += entry.packetsReceived ?? 0;
            }
            if (entry.type === 'outbound-rtp' && entry.kind === 'audio') {
              outboundAudio += entry.packetsSent ?? 0;
            }
            if (entry.type === 'inbound-rtp' && entry.kind === 'video') {
              inboundVideo += entry.packetsReceived ?? 0;
            }
            if (entry.type === 'outbound-rtp' && entry.kind === 'video') {
              outboundVideo += entry.packetsSent ?? 0;
            }
          }
          return { inboundAudio, outboundAudio, inboundVideo, outboundVideo };
        } catch {
          return null;
        }
      };
      const entries = (window.__rtcPeers ?? []).filter((entry) => entry.peer);
      const before = [];
      for (const entry of entries) {
        before.push({ entry, state: entry.peer.connectionState, totals: await totals(entry.peer) });
      }
      await new Promise((resolve) => setTimeout(resolve, ms));
      const out = [];
      for (const saved of before) {
        const after = await totals(saved.entry.peer);
        if (!saved.totals || !after) continue;
        out.push({
          livekit: saved.entry.livekit,
          state: saved.entry.peer.connectionState,
          inboundAudio: after.inboundAudio - saved.totals.inboundAudio,
          outboundAudio: after.outboundAudio - saved.totals.outboundAudio,
          inboundVideo: after.inboundVideo - saved.totals.inboundVideo,
          outboundVideo: after.outboundVideo - saved.totals.outboundVideo,
        });
      }
      return out;
    }, duration);
  const audioSendParams = async (page) =>
    page.evaluate(() => {
      const out = [];
      for (const item of window.__rtcPeers ?? []) {
        const peer = item.peer;
        if (!peer || !item.livekit || peer.connectionState !== 'connected') continue;
        for (const sender of peer.getSenders()) {
          if (!sender.track || sender.track.kind !== 'audio') continue;
          const params = sender.getParameters();
          const encoding = (params.encodings ?? [])[0] ?? {};
          out.push({
            maxBitrate: encoding.maxBitrate ?? null,
            priority: encoding.priority ?? null,
            networkPriority: encoding.networkPriority ?? null,
          });
        }
      }
      return out;
    });

  const made = await api(owner.context, 'POST', '/api/guilds', {
    name: 'SFU Client Lab',
    iconColor: '#5865f2',
  });
  assert.ok([200, 201].includes(made.status), `create guild: ${JSON.stringify(made.body)}`);
  const guild = made.body.guild;
  const voiceRes = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'Voice Lab',
    type: 'voice',
  });
  assert.equal(voiceRes.status, 201, `create voice channel: ${JSON.stringify(voiceRes.body)}`);
  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await api(owner.context, 'GET', `/api/guilds/${guild.id}/settings`);
    invite = settings.body?.invites?.[0]?.code;
  }
  assert.ok(invite, 'the new server has an invite code');
  const joined = await api(member.context, 'POST', `/api/invites/${invite}`);
  assert.equal(joined.status, 200, `member joins: ${JSON.stringify(joined.body)}`);

  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await member.page.reload({ waitUntil: 'domcontentloaded' });
  await enterGuild(owner.page);
  await enterGuild(member.page);

  await joinVoice(owner.page);
  await waitConnected(owner.page);
  await joinVoice(member.page);
  await waitConnected(member.page);
  note(
    await until(async () =>
      sfuChip(owner.page).first().isVisible().catch(() => false), 20000),
    'owner SFU connected chip is shown',
  );
  note(
    await until(async () =>
      sfuChip(member.page).first().isVisible().catch(() => false), 20000),
    'member SFU connected chip is shown',
  );

  for (const page of [owner.page, member.page]) {
    await until(async () => (await audioSnapshot(page)).players >= 1, 15000, 250);
  }
  const ownerSnap = await audioSnapshot(owner.page);
  const memberSnap = await audioSnapshot(member.page);
  const ownerDeltas = await measurePeers(owner.page);
  const memberDeltas = await measurePeers(member.page);
  for (const [who, snap, deltas] of [
    ['owner', ownerSnap, ownerDeltas],
    ['member', memberSnap, memberDeltas],
  ]) {
    note(
      snap.tokenCalls.some((call) => call.status === 200),
      `${who} requested an SFU token`,
      JSON.stringify(snap.tokenCalls),
    );
    note(snap.livekitLoaded, `${who} loaded the local LiveKit SDK`);
    note(snap.players >= 1, `${who} has a remote audio element`, `players=${snap.players}`);
    const liveAudio = deltas.filter(
      (peer) => peer.livekit && peer.inboundAudio > 0,
    );
    note(
      liveAudio.length >= 1,
      `${who} receives audio packets over a LiveKit connection`,
      JSON.stringify(deltas),
    );
    const meshPeers = deltas.filter(
      (peer) => !peer.livekit && peer.state === 'connected',
    );
    note(
      meshPeers.length >= 1 &&
        meshPeers.every((peer) => peer.inboundAudio === 0 && peer.outboundAudio === 0),
      `${who} mesh peer carries no audio while SFU is active`,
      JSON.stringify(meshPeers),
    );
  }

  const ownerAudio = await sampleAudible(owner.page);
  note(ownerAudio.ok, 'owner hears the remote tone through SFU', JSON.stringify(ownerAudio.sample));
  const memberAudio = await sampleAudible(member.page);
  note(memberAudio.ok, 'member hears the remote tone through SFU', JSON.stringify(memberAudio.sample));

  // A live quality change republishes the SFU audio with a new bitrate cap and
  // must keep the call and both audio paths working.
  const startParams = await audioSendParams(owner.page);
  note(
    startParams.length === 1 && startParams[0].maxBitrate === 64000,
    'SFU audio sender starts at 64 kbps',
    JSON.stringify(startParams),
  );
  await owner.page.locator('[title="Account settings"]').click();
  await owner.page.locator('.settings-pane').getByRole('button', { name: 'Account and plans' }).click();
  await owner.page.getByRole('button', { name: /Studio/ }).click();
  const studioChanged = await until(async () => {
    const params = await audioSendParams(owner.page);
    return params.length === 1 && params[0].maxBitrate === 96000;
  }, 15000, 200);
  const studioParams = await audioSendParams(owner.page);
  note(studioChanged, 'live SFU bitrate changes to 96 kbps', JSON.stringify(studioParams));
  note(
    studioChanged &&
      (studioParams[0].priority === 'high' || studioParams[0].networkPriority === 'high'),
    'retuned SFU sender keeps high priority',
    JSON.stringify(studioParams),
  );
  await owner.page.getByRole('button', { name: /Low/ }).click();
  const lowChanged = await until(async () => {
    const params = await audioSendParams(owner.page);
    return params.length === 1 && params[0].maxBitrate === 32000;
  }, 15000, 200);
  const lowParams = await audioSendParams(owner.page);
  note(lowChanged, 'live SFU bitrate changes to 32 kbps', JSON.stringify(lowParams));
  const ownerAfterRetune = await sampleAudible(owner.page);
  const memberAfterRetune = await sampleAudible(member.page);
  note(ownerAfterRetune.ok, 'owner still hears audio after live bitrate changes');
  note(memberAfterRetune.ok, 'member still hears audio after live bitrate changes');
  const ownerRetuneDeltas = await measurePeers(owner.page);
  const memberRetuneDeltas = await measurePeers(member.page);
  note(
    ownerRetuneDeltas.some((peer) => peer.livekit && peer.outboundAudio > 0),
    'owner keeps sending SFU audio after live bitrate changes',
    JSON.stringify(ownerRetuneDeltas),
  );
  note(
    memberRetuneDeltas.some((peer) => peer.livekit && peer.inboundAudio > 0),
    'member keeps receiving SFU audio after live bitrate changes',
    JSON.stringify(memberRetuneDeltas),
  );
  await owner.page.locator('[title="Back"]').click();

  // Speaking indicators read the local microphone analyser; the tone should make
  // the mic button show Talking.
  note(
    await until(
      async () => (await owner.page.locator('button[title="Talking"]').count()) > 0,
      8000,
    ),
    'owner speaking indicator turns on',
  );

  // Camera and screen share keep using the mesh video lines while SFU carries audio.
  await owner.page.getByRole('button', { name: 'Camera', exact: true }).first().click();
  const cameraSeen = await until(
    async () =>
      (await member.page.evaluate(
        () => [...document.querySelectorAll('video')].filter((video) => video.videoWidth > 0).length,
      )) >= 1,
    15000,
  );
  note(cameraSeen, 'member sees the owner camera while SFU is active');
  await owner.page.getByRole('button', { name: 'Share screen', exact: true }).first().click();
  const screenSeen = await until(
    async () =>
      (await member.page.evaluate(
        () => [...document.querySelectorAll('video')].filter((video) => video.videoWidth > 0).length,
      )) >= 2,
    15000,
  );
  note(screenSeen, 'member sees the owner screen while SFU is active');
  const memberVideoDeltas = await measurePeers(member.page, 1600);
  const meshVideo = memberVideoDeltas.filter(
    (peer) => !peer.livekit && peer.state === 'connected' && peer.inboundVideo > 0,
  );
  note(
    meshVideo.length >= 1,
    'mesh peer still carries video frames',
    JSON.stringify(memberVideoDeltas),
  );

  // Fallback: leave, answer every SFU token request with 503, and rejoin.
  await owner.page.locator('button[title="Disconnect"]').first().click();
  await member.page.locator('button[title="Disconnect"]').first().click();
  await until(
    async () =>
      (await owner.page.locator('button[title="Disconnect"]').count()) === 0 &&
      (await member.page.locator('button[title="Disconnect"]').count()) === 0,
    10000,
  );
  const offlineToken = (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'SFU voice is not configured on this server.' }),
    });
  await owner.context.route('**/voice/sfu-token', offlineToken);
  await member.context.route('**/voice/sfu-token', offlineToken);
  await owner.page.evaluate(() => {
    window.__sfuTokenCalls = [];
  });
  await member.page.evaluate(() => {
    window.__sfuTokenCalls = [];
  });
  await joinVoice(owner.page);
  await waitConnected(owner.page);
  await joinVoice(member.page);
  await waitConnected(member.page);
  await wait(1500);
  note(
    (await sfuChip(owner.page).count()) === 0 && (await sfuChip(member.page).count()) === 0,
    'SFU chip stays hidden when the token endpoint is 503',
  );
  const ownerFallback = await audioSnapshot(owner.page);
  const memberFallback = await audioSnapshot(member.page);
  const ownerFallbackDeltas = await measurePeers(owner.page);
  const memberFallbackDeltas = await measurePeers(member.page);
  for (const [who, snap, deltas] of [
    ['owner', ownerFallback, ownerFallbackDeltas],
    ['member', memberFallback, memberFallbackDeltas],
  ]) {
    note(
      snap.tokenCalls.some((call) => call.status === 503),
      `${who} tried the SFU token endpoint and got 503`,
      JSON.stringify(snap.tokenCalls),
    );
    const meshAudio = deltas.filter(
      (peer) => !peer.livekit && peer.state === 'connected' && peer.inboundAudio > 0 && peer.outboundAudio > 0,
    );
    note(
      meshAudio.length >= 1,
      `${who} falls back to mesh audio`,
      JSON.stringify(deltas),
    );
  }
  const ownerMeshAudio = await sampleAudible(owner.page);
  note(
    ownerMeshAudio.ok,
    'owner hears the remote tone over mesh fallback',
    JSON.stringify(ownerMeshAudio.sample),
  );

  // Stage: the first joiner speaks over SFU, a second joiner listens without
  // publishing, and a moderator promotion reconnects to publish.
  await owner.context.unroute('**/voice/sfu-token');
  await member.context.unroute('**/voice/sfu-token');
  await owner.page.locator('button[title="Disconnect"]').first().click();
  await member.page.locator('button[title="Disconnect"]').first().click();
  await until(
    async () =>
      (await owner.page.locator('button[title="Disconnect"]').count()) === 0 &&
      (await member.page.locator('button[title="Disconnect"]').count()) === 0,
    10000,
  );
  const stageRes = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'Stage Lab',
    type: 'stage',
  });
  assert.equal(stageRes.status, 201, `create stage channel: ${JSON.stringify(stageRes.body)}`);
  const stageId = stageRes.body.channel.id;
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await member.page.reload({ waitUntil: 'domcontentloaded' });
  await enterGuild(owner.page);
  await enterGuild(member.page);
  await joinVoice(owner.page, 'Stage Lab');
  await waitConnected(owner.page);
  note(await waitSfuChip(owner.page), 'stage speaker SFU connected');
  await joinVoice(member.page, 'Stage Lab');
  await waitConnected(member.page);
  note(await waitSfuChip(member.page), 'stage listener SFU connected');
  await wait(1200);
  const memberListener = await measurePeers(member.page, 1500);
  const memberLive = memberListener.find((peer) => peer.livekit && peer.state === 'connected');
  note(
    Boolean(memberLive) && memberLive.inboundAudio > 0 && memberLive.outboundAudio === 0,
    'stage listener receives SFU audio and does not publish',
    JSON.stringify(memberListener),
  );

  const cookies = await owner.context.cookies(BASE);
  const cookie = cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const moderator = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws`, { headers: { cookie } });
  await new Promise((resolve, reject) => {
    moderator.once('open', resolve);
    moderator.once('error', reject);
  });
  await new Promise((resolve) => {
    moderator.on('message', (raw) => {
      try {
        if (JSON.parse(String(raw))?.type === 'ready') resolve();
      } catch {
        /* ignore */
      }
    });
  });
  moderator.send(
    JSON.stringify({
      type: 'voice:stage',
      channelId: stageId,
      action: 'invite',
      targetId: member.user.id,
    }),
  );
  const promoted = await until(async () => {
    const deltas = await measurePeers(member.page, 1200);
    const live = deltas.find((peer) => peer.livekit && peer.state === 'connected');
    return Boolean(live) && live.outboundAudio > 0;
  }, 20000, 1200);
  note(promoted, 'promoted stage speaker reconnects SFU and publishes');
  note(await waitSfuChip(member.page), 'promoted stage speaker keeps SFU connected');
  const ownerHearsSpeaker = await sampleAudible(owner.page);
  note(
    ownerHearsSpeaker.ok,
    'owner hears the promoted speaker through SFU',
    JSON.stringify(ownerHearsSpeaker.sample),
  );

  // Demotion: back to the audience, the listener keeps receiving SFU audio
  // but stops publishing its microphone.
  moderator.send(
    JSON.stringify({
      type: 'voice:stage',
      channelId: stageId,
      action: 'audience',
      targetId: member.user.id,
    }),
  );
  const demoted = await until(async () => {
    const deltas = await measurePeers(member.page, 1200);
    const live = deltas.find((peer) => peer.livekit && peer.state === 'connected');
    return Boolean(live) && live.outboundAudio === 0 && live.inboundAudio > 0;
  }, 15000, 1200);
  moderator.close();
  note(demoted, 'demoted stage listener stays on SFU and stops publishing');
  note(await waitSfuChip(member.page), 'demoted stage listener keeps SFU connected');
} catch (error) {
  failed = true;
  console.error('SFU client check failed:', error instanceof Error ? error.stack : error);
  if (server) console.error('server log tail:\n' + serverLog().slice(-2000));
} finally {
  try {
    await browser?.close();
  } catch {
    /* best effort */
  }
  try {
    server?.kill();
  } catch {
    /* best effort */
  }
  await wait(300);
  await admin.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`).catch(() => undefined);
  await admin.end().catch(() => undefined);
}
console.log(failed ? 'SFU client check FAILED' : 'SFU client check passed');
process.exit(failed ? 1 : 0);
