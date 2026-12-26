// Live Rust SFU check against a real local LiveKit server in Docker.
//
// Run with a throwaway local Postgres URL:
//   DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres \
//     node scripts/checks/rust-sfu-live.mjs
//
// Starts a temporary database, the built Rust server and LiveKit 1.x. Checks:
// - browser CSP allows the SFU origin;
// - server voice uses LiveKit audio; normal leave calls RemoveParticipant;
// - a direct LiveKit RemoveParticipant delivers a signed webhook that clears
//   the Cove seat;
// - stage promotion/demotion reconnects the speaker and updates LiveKit;
// - DM and hangout calls use SFU behind SFU_DM=1 and fall back to mesh when off;
// - deleting an active voice channel calls LiveKit DeleteRoom;
// - fallback to mesh audio when the SFU token route answers 503.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import pg from 'pg';
import WebSocket from 'ws';
import { freePort } from './free-port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASE_DB = String(process.env.DATABASE_URL ?? '').trim();
const SFU_API_KEY = String(process.env.SFU_API_KEY ?? 'devkey').trim();
const SFU_API_SECRET = String(process.env.SFU_API_SECRET ?? '0123456789abcdef0123456789abcdef').trim();
const PASSWORD = 'Cove-sfu-live-2026';
const STAMP = `${Date.now().toString(36)}${process.pid.toString(36).slice(-3)}`;
const DB_NAME = `cove_sfu_live_${STAMP}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;

if (!BASE_DB) {
  console.error('Set DATABASE_URL to a local Postgres URL with create-database rights.');
  process.exit(2);
}

function   note(ok, label, detail = '') {
  checks += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${checks} - ${label}${detail ? ` — ${detail}` : ''}`);
  assert.ok(ok, detail ? `${label} — ${detail}` : label);
}

async function until(fn, timeout = 45000, step = 200) {
  const end = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch (error) {
      lastError = error;
    }
    await sleep(step);
  }
  if (lastError) throw lastError;
  return false;
}

function adminToken(grant) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = enc({ alg: 'HS256', typ: 'JWT' });
  const body = enc({ iss: SFU_API_KEY, nbf: now - 5, iat: now, exp: now + 600, video: grant });
  const sig = crypto.createHmac('sha256', SFU_API_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

let SFU_URL = '';
async function twirp(method, body, grant = { roomList: true, roomCreate: true }) {
  const response = await fetch(`${SFU_URL}/twirp/livekit.RoomService/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${adminToken(grant)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, body: data };
}

async function listParticipants(room) {
  const result = await twirp('ListParticipants', { room }, { roomList: true, roomAdmin: true, room });
  assert.equal(result.status, 200, `ListParticipants ${room}: ${JSON.stringify(result.body)}`);
  return Array.isArray(result.body?.participants) ? result.body.participants : [];
}

async function listRooms() {
  const result = await twirp('ListRooms', {});
  assert.equal(result.status, 200, `ListRooms: ${JSON.stringify(result.body)}`);
  return Array.isArray(result.body?.rooms) ? result.body.rooms : [];
}

async function createDatabase() {
  const admin = new pg.Client({ connectionString: BASE_DB });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${DB_NAME}"`);
  const testUrl = new URL(BASE_DB);
  testUrl.pathname = `/${DB_NAME}`;
  return { admin, testUrl: testUrl.toString() };
}

let livekit = null;
let livekitLog = '';
async function startLiveKit(webhookUrl) {
  const lkPort = await freePort();
  const rtcPort = await freePort();
  SFU_URL = `http://127.0.0.1:${lkPort}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-livekit-live-'));
  const configPath = path.join(dir, 'livekit.yaml');
  fs.writeFileSync(
    configPath,
    [
      `port: ${lkPort}`,
      'rtc:',
      '  node_ip: 127.0.0.1',
      `  tcp_port: ${rtcPort}`,
      '  port_range_start: 50100',
      '  port_range_end: 50120',
      '  use_external_ip: false',
      'keys:',
      `  ${SFU_API_KEY}: ${SFU_API_SECRET}`,
      'webhook:',
      `  api_key: ${SFU_API_KEY}`,
      '  urls:',
      `    - ${webhookUrl}`,
      'logging:',
      '  level: debug',
    ].join('\n'),
  );
  const name = `cove-sfu-live-${STAMP}`;
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--name',
      name,
      '-p',
      `${lkPort}:${lkPort}/tcp`,
      '-p',
      `${rtcPort}:${rtcPort}/tcp`,
      '-p',
      '50100-50120:50100-50120/udp',
      '-v',
      `${configPath}:/livekit.yaml:ro`,
      'livekit/livekit-server:latest',
      '--config',
      '/livekit.yaml',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.on('data', (chunk) => {
    livekitLog += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    livekitLog += String(chunk);
  });
  const ready = await until(async () => {
    if (child.exitCode !== null) return false;
    try {
      const response = await fetch(`${SFU_URL}/`);
      return response.status > 0;
    } catch {
      return false;
    }
  }, 30000, 250);
  if (!ready) {
    child.kill();
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    throw new Error(`LiveKit did not start:\n${livekitLog.slice(-2000)}`);
  }
  livekit = { child, name, dir, configPath, getLog: () => livekitLog };
  return livekit;
}

async function stopLiveKit() {
  if (!livekit) return;
  const current = livekit;
  livekit = null;
  try {
    spawnSync('docker', ['rm', '-f', current.name], { stdio: 'ignore' });
    current.child.kill();
    await until(() => current.child.exitCode !== null, 5000, 150);
  } catch {
    /* best effort */
  }
  try {
    fs.rmSync(current.dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

let server = null;
let serverLog = '';
async function startRustServer(testUrl, port) {
  const binary = path.join(
    ROOT,
    'rust',
    'target',
    'debug',
    process.platform === 'win32' ? 'cove-server.exe' : 'cove-server',
  );
  assert.ok(fs.existsSync(binary), `Rust server binary not found: ${binary}`);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(binary, [], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      HOST: '0.0.0.0',
      COVE_PORT: String(port),
      PORT: String(port),
      SITE_ORIGIN: base,
      NODE_ENV: 'test',
      ALLOW_SIGNUP: 'true',
      COVE_EMAIL_DEBUG: '1',
      BREVO_API_KEY: '',
      TURNSTILE_SECRET_KEY: '',
      TURNSTILE_SITE_KEY: '',
      COVE_RATE_LIMIT: 'off',
      COVE_ANALYTICS: 'off',
      SFU_URL,
      SFU_API_KEY,
      SFU_API_SECRET,
      SFU_DM: '1',
      SFU_SERVER_API: 'on',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    serverLog += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    serverLog += String(chunk);
  });
  const ready = await until(async () => {
    if (child.exitCode !== null) return false;
    try {
      const response = await fetch(`${base}/api/status`);
      return response.ok;
    } catch {
      return false;
    }
  }, 45000, 200);
  if (!ready) {
    child.kill();
    throw new Error(`Rust server did not start:\n${serverLog.slice(-2500)}`);
  }
  return { child, base };
}

let browser = null;
let BASE = '';
const allContexts = [];

function initScript() {
  window.__sfuTokenCalls = [];
  window.__rtcPeers = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url || '';
    const response = await realFetch(input, init);
    if (url.includes('/sfu-token')) {
      window.__sfuTokenCalls.push({ url, status: response.status });
    }
    return response;
  };
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = new Proxy(Native, {
    construct(target, args) {
      const peer = new target(...args);
      const stack = String(new Error().stack ?? '');
      window.__rtcPeers.push({ peer, livekit: stack.includes('livekit') });
      return peer;
    },
  });
  if (navigator.mediaDevices) {
    const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints && constraints.audio && !constraints.video) {
        const audio = new AudioContext();
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        const destination = audio.createMediaStreamDestination();
        oscillator.frequency.value = 440;
        gain.gain.value = 0.25;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        await audio.resume();
        window.__toneCtx = audio;
        return destination.stream;
      }
      return realGetUserMedia(constraints);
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

async function makeAccount(label) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  allContexts.push(context);
  await context.addInitScript(initScript);
  const username = `sfu_${label}_${STAMP.slice(-6)}`.slice(0, 24);
  const email = `${username}@example.test`;
  const registered = await api(context, 'POST', '/api/auth/register', {
    username,
    displayName: `SFU ${label}`,
    password: PASSWORD,
    email,
  });
  assert.equal(registered.status, 201, `register ${username}: ${JSON.stringify(registered.body)}`);
  if (registered.body?.verify) {
    assert.ok(registered.body.debugCode, 'debug code is present');
    const verified = await api(context, 'POST', '/api/auth/verify-email', {
      username,
      code: registered.body.debugCode,
    });
    assert.equal(verified.status, 200, `verify ${username}: ${JSON.stringify(verified.body)}`);
  }
  await api(context, 'POST', '/api/me/onboarding/dismiss', {});
  const me = await api(context, 'GET', '/api/me');
  assert.equal(me.status, 200, `me ${username}`);
  const page = await context.newPage();
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-connection].online').waitFor({ state: 'visible', timeout: 30000 });
  return { context, page, username, user: me.body.user };
}

async function reload(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-connection].online').waitFor({ state: 'visible', timeout: 30000 });
}

async function selectGuildChannel(page, guildId, channelId, _name) {
  await page.goto(`${BASE}/app?guild=${encodeURIComponent(guildId)}&channel=${encodeURIComponent(channelId)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-connection].online').waitFor({ state: 'visible', timeout: 30000 });
  await page.locator(`[data-voice-panel] [data-voice-join="${channelId}"]`).waitFor({
    state: 'visible',
    timeout: 20000,
  });
}

const sfuChip = (page) => page.locator('[data-voice-panel] .voice-hint.live');
const voiceUsers = (page) => page.locator('[data-voice-panel] [data-voice-user]');

async function waitJoined(page) {
  await page.locator('[data-voice-panel] [data-voice-mute]').waitFor({ state: 'visible', timeout: 45000 });
}
async function waitSfu(page, timeout = 25000) {
  return until(async () => {
    const chip = sfuChip(page).first();
    return (await chip.count()) > 0 && (await chip.textContent())?.includes('SFU');
  }, timeout);
}

async function tokenCalls(page) {
  return page.evaluate(() => window.__sfuTokenCalls ?? []);
}

async function measurePeers(page, duration = 1200) {
  return page.evaluate(async (ms) => {
    const totals = async (peer) => {
      try {
        const stats = await peer.getStats();
        let inboundAudio = 0;
        let outboundAudio = 0;
        for (const entry of stats.values()) {
          if (entry.type === 'inbound-rtp' && entry.kind === 'audio') inboundAudio += entry.packetsReceived ?? 0;
          if (entry.type === 'outbound-rtp' && entry.kind === 'audio') outboundAudio += entry.packetsSent ?? 0;
        }
        return { inboundAudio, outboundAudio };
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
        livekit: Boolean(saved.entry.livekit),
        state: saved.entry.peer.connectionState,
        inboundAudio: after.inboundAudio - saved.totals.inboundAudio,
        outboundAudio: after.outboundAudio - saved.totals.outboundAudio,
      });
    }
    return out;
  }, duration);
}

async function audioSendParams(page) {
  return page.evaluate(() => {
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
      for (let index = 0; index < 12; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        analyser.getFloatTimeDomainData(samples);
        if (index >= 4) {
          let energy = 0;
          for (const value of samples) energy += value * value;
          sum += Math.sqrt(energy / samples.length);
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

let admin = null;
let failed = false;
try {
  const madeDb = await createDatabase();
  admin = madeDb.admin;
  const testUrl = madeDb.testUrl;
  const rustPort = await freePort();
  BASE = `http://127.0.0.1:${rustPort}`;
  await startLiveKit(`http://host.docker.internal:${rustPort}/api/sfu/webhook`);
  server = await startRustServer(testUrl, rustPort);

  const pageHtml = await fetch(`${BASE}/app`);
  const pageCsp = pageHtml.headers.get('content-security-policy') ?? '';
  const sfuOrigin = new URL(SFU_URL).origin;
  note(pageCsp.includes(sfuOrigin), 'browser CSP allows the local LiveKit origin', sfuOrigin);

  browser = await chromium.launch({
    headless: true,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });
  const owner = await makeAccount('owner');
  const member = await makeAccount('member');
  await owner.context.grantPermissions(['microphone']).catch(() => undefined);
  await member.context.grantPermissions(['microphone']).catch(() => undefined);
  const ownerPage = owner.page;
  const memberPage = member.page;

  const guildRes = await api(owner.context, 'POST', '/api/guilds', {
    name: 'SFU Live Lab',
    iconColor: '#5865f2',
  });
  assert.ok([200, 201].includes(guildRes.status), `create guild: ${JSON.stringify(guildRes.body)}`);
  const guild = guildRes.body.guild;
  assert.ok(guild?.id, 'guild id');
  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await api(owner.context, 'GET', `/api/guilds/${guild.id}/settings`);
    invite = settings.body?.invites?.[0]?.code;
  }
  assert.ok(invite, 'guild invite code');
  const joined = await api(member.context, 'POST', `/api/invites/${invite}`, {});
  assert.equal(joined.status, 200, `member joins guild: ${JSON.stringify(joined.body)}`);

  const voiceRes = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'Voice Live',
    type: 'voice',
  });
  assert.equal(voiceRes.status, 201, `voice channel: ${JSON.stringify(voiceRes.body)}`);
  const voiceId = voiceRes.body.channel.id;
  await reload(ownerPage);
  await reload(memberPage);
  await selectGuildChannel(ownerPage, guild.id, voiceId, 'Voice Live');
  await selectGuildChannel(memberPage, guild.id, voiceId, 'Voice Live');

  await ownerPage.locator(`[data-voice-panel] [data-voice-join="${voiceId}"]`).click();
  await waitJoined(ownerPage);
  await memberPage.locator(`[data-voice-panel] [data-voice-join="${voiceId}"]`).click();
  await waitJoined(memberPage);
  note(await waitSfu(ownerPage), 'owner voice SFU connected chip');
  note(await waitSfu(memberPage), 'member voice SFU connected chip');
  note(
    await until(async () => (await voiceUsers(ownerPage).count()) >= 2),
    'both voice seats appear',
  );

  const ownerCalls = await tokenCalls(ownerPage);
  const memberCalls = await tokenCalls(memberPage);
  note(
    ownerCalls.some((call) => call.status === 200 && call.url.includes(`/channels/${voiceId}/voice/sfu-token`)),
    'owner requested server voice SFU token',
  );
  note(
    memberCalls.some((call) => call.status === 200 && call.url.includes(`/channels/${voiceId}/voice/sfu-token`)),
    'member requested server voice SFU token',
  );
  for (const [who, page] of [['owner', ownerPage], ['member', memberPage]]) {
    const snap = await page.evaluate(() => ({
      livekit: Boolean(window.LivekitClient?.Room),
      players: [...document.querySelectorAll('audio')].filter(
        (element) =>
          element.srcObject instanceof MediaStream &&
          element.srcObject.getAudioTracks().some((track) => track.readyState === 'live'),
      ).length,
    }));
    note(snap.livekit, `${who} loaded bundled LiveKit SDK`);
    note(
      await until(async () =>
        (await page.evaluate(() =>
          [...document.querySelectorAll('audio')].filter(
            (element) =>
              element.srcObject instanceof MediaStream &&
              element.srcObject.getAudioTracks().some((track) => track.readyState === 'live'),
          ).length,
        )) >= 1, 15000, 250),
      `${who} has a remote audio player`,
    );
    const deltas = await measurePeers(page);
    const live = deltas.find((entry) => entry.livekit && entry.state === 'connected' && entry.inboundAudio > 0);
    note(Boolean(live), `${who} receives SFU audio packets`, JSON.stringify(deltas));
    const meshAudio = deltas.filter(
      (entry) => !entry.livekit && entry.state === 'connected' && (entry.inboundAudio > 0 || entry.outboundAudio > 0),
    );
    note(meshAudio.length === 0, `${who} mesh peer carries no audio while SFU is active`, JSON.stringify(meshAudio));
  }
  note((await sampleAudible(ownerPage)).ok, 'owner hears the remote SFU tone');
  note((await sampleAudible(memberPage)).ok, 'member hears the remote SFU tone');

  // A live quality change republishes the SFU audio with a new bitrate cap and
  // must keep the call and both audio paths working.
  const startParams = await audioSendParams(ownerPage);
  note(
    startParams.length === 1 && startParams[0].maxBitrate === 64000,
    'SFU audio sender starts at 64 kbps',
    JSON.stringify(startParams),
  );
  await ownerPage.locator('[data-open-settings]').click();
  await ownerPage.locator('[data-settings-modal]').waitFor({ state: 'visible', timeout: 10000 });
  await ownerPage.locator('[data-settings-tab="account"]').click();
  const bitrateSelect = ownerPage.locator('[data-settings-voice-bitrate]');
  await bitrateSelect.waitFor({ state: 'visible', timeout: 10000 });
  await bitrateSelect.selectOption('96');
  const studioChanged = await until(async () => {
    const params = await audioSendParams(ownerPage);
    return params.length === 1 && params[0].maxBitrate === 96000;
  }, 15000, 200);
  const studioParams = await audioSendParams(ownerPage);
  note(studioChanged, 'live SFU bitrate changes to 96 kbps', JSON.stringify(studioParams));
  note(
    studioChanged &&
      (studioParams[0].priority === 'high' || studioParams[0].networkPriority === 'high'),
    'retuned SFU sender keeps high priority',
    JSON.stringify(studioParams),
  );
  await bitrateSelect.selectOption('32');
  const lowChanged = await until(async () => {
    const params = await audioSendParams(ownerPage);
    return params.length === 1 && params[0].maxBitrate === 32000;
  }, 15000, 200);
  const lowParams = await audioSendParams(ownerPage);
  note(lowChanged, 'live SFU bitrate changes to 32 kbps', JSON.stringify(lowParams));
  const ownerAfterRetune = await sampleAudible(ownerPage);
  const memberAfterRetune = await sampleAudible(memberPage);
  note(ownerAfterRetune.ok, 'owner still hears audio after live bitrate changes');
  note(memberAfterRetune.ok, 'member still hears audio after live bitrate changes');
  const ownerRetuneDeltas = await measurePeers(ownerPage);
  const memberRetuneDeltas = await measurePeers(memberPage);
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
  await ownerPage.locator('[data-close-settings]').click();

  // Maybe verify live participants include both identities; then member leaves via UI.
  const voiceRoomName = `channel:${voiceId}`;
  const beforeLeave = await listParticipants(voiceRoomName);
  note(
    beforeLeave.some((participant) => participant.identity === owner.user.id) &&
      beforeLeave.some((participant) => participant.identity === member.user.id),
    'LiveKit lists both Rust browser participants',
  );
  await memberPage.locator('[data-voice-panel] [data-voice-leave]').click();
  await until(async () => (await listParticipants(voiceRoomName)).every((p) => p.identity !== member.user.id));
  note(
    (await listParticipants(voiceRoomName)).every((participant) => participant.identity !== member.user.id),
    'normal Rust voice leave calls RemoveParticipant on LiveKit',
  );
  await memberPage.locator(`[data-voice-panel] [data-voice-join="${voiceId}"]`).click();
  await waitJoined(memberPage);
  await until(async () => (await listParticipants(voiceRoomName)).some((p) => p.identity === member.user.id));
  await until(async () => (await voiceUsers(ownerPage).count()) >= 2, 15000, 200);
  await sleep(1200);

  // Direct LiveKit removal bypasses Rust; the signed webhook must clean the seat.
  const directRemove = await twirp(
    'RemoveParticipant',
    { room: voiceRoomName, identity: member.user.id },
    { roomAdmin: true, room: voiceRoomName },
  );
  note(directRemove.status === 200, 'direct LiveKit RemoveParticipant succeeded', String(directRemove.status));
  const seatCleaned = await until(async () => (await voiceUsers(ownerPage).count()) === 1, 15000, 250);
  note(seatCleaned, 'real LiveKit webhook clears the removed member seat');
  note(await waitSfu(ownerPage), 'owner stays connected to SFU after webhook');
  note(!(await memberPage.locator('[data-voice-panel] [data-voice-mute]').count()), 'removed member leaves SFU voice UI');

  await ownerPage.locator('[data-voice-panel] [data-voice-leave]').click();
  await ownerPage.locator(`[data-voice-panel] [data-voice-join="${voiceId}"]`).waitFor({
    state: 'visible',
    timeout: 20000,
  });

  // Stage: owner speaker, member listener; promote and demote through the real socket.
  const stageRes = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'Stage Live',
    type: 'stage',
  });
  assert.equal(stageRes.status, 201, `stage channel: ${JSON.stringify(stageRes.body)}`);
  const stageId = stageRes.body.channel.id;
  await reload(ownerPage);
  await reload(memberPage);
  await selectGuildChannel(ownerPage, guild.id, stageId, 'Stage Live');
  await selectGuildChannel(memberPage, guild.id, stageId, 'Stage Live');
  await ownerPage.locator(`[data-voice-panel] [data-voice-join="${stageId}"]`).click();
  await waitJoined(ownerPage);
  note(await waitSfu(ownerPage), 'stage speaker SFU connected');
  await memberPage.locator(`[data-voice-panel] [data-voice-join="${stageId}"]`).click();
  await waitJoined(memberPage);
  note(await waitSfu(memberPage), 'stage listener SFU connected');
  await until(async () => (await memberPage.locator('[data-voice-panel]').textContent())?.includes('Listener'));
  await sleep(800);
  const listenerDeltas = await measurePeers(memberPage, 1500);
  const listenerLive = listenerDeltas.find((entry) => entry.livekit && entry.state === 'connected');
  note(
    Boolean(listenerLive) && listenerLive.inboundAudio > 0 && listenerLive.outboundAudio === 0,
    'stage listener receives SFU audio and does not publish',
    JSON.stringify(listenerDeltas),
  );

  const cookies = await owner.context.cookies(BASE);
  const cookie = cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const moderator = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws`, { headers: { cookie } });
  await new Promise((resolve, reject) => {
    moderator.once('open', resolve);
    moderator.once('error', reject);
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('moderator socket ready timeout')), 15000);
    moderator.on('message', (raw) => {
      try {
        if (JSON.parse(String(raw))?.type === 'ready') {
          clearTimeout(timer);
          resolve();
        }
      } catch {
        /* ignore */
      }
    });
  });
  moderator.send(JSON.stringify({ type: 'voice:stage', channelId: stageId, action: 'invite', targetId: member.user.id }));
  const promoted = await until(async () => {
    const text = await memberPage.locator('[data-voice-panel]').textContent().catch(() => '');
    return Boolean(text && text.includes('Speaker'));
  }, 15000);
  note(promoted, 'moderator promotes stage listener to speaker');
  if (await until(async () => {
    const button = memberPage.locator('[data-voice-panel] [data-voice-mute]').first();
    return ((await button.count()) > 0 && (await button.textContent().catch(() => ''))?.includes('Unmute'));
  }, 10000)) {
    await memberPage.evaluate(() => {
      const button = document.querySelector('[data-voice-panel] [data-voice-mute]');
      if (button && button.textContent.includes('Unmute')) button.click();
    });
  }
  note(await waitSfu(memberPage), 'promoted speaker stays on the same SFU connection');
  const promotedDeltas = await until(async () => {
    const deltas = await measurePeers(memberPage, 1200);
    return deltas.find((entry) => entry.livekit && entry.state === 'connected' && entry.outboundAudio > 0)
      ? deltas
      : false;
  }, 25000, 1200);
  note(Boolean(promotedDeltas), 'promoted speaker publishes SFU audio', JSON.stringify(promotedDeltas || []));
  note((await sampleAudible(ownerPage)).ok, 'owner hears the promoted speaker tone');

  moderator.send(JSON.stringify({ type: 'voice:stage', channelId: stageId, action: 'audience', targetId: member.user.id }));
  const demoted = await until(async () => {
    const deltas = await measurePeers(memberPage, 1200);
    const live = deltas.find((entry) => entry.livekit && entry.state === 'connected');
    return Boolean(live) && live.outboundAudio === 0 && live.inboundAudio > 0;
  }, 20000, 1200);
  moderator.close();
  note(demoted, 'demoted listener stays on SFU and stops publishing');
  note(await waitSfu(memberPage), 'demoted listener keeps SFU connected');
  await ownerPage.locator('[data-voice-panel] [data-voice-leave]').click();
  await memberPage.locator('[data-voice-panel] [data-voice-leave]').click();

  // DM call uses SFU.
  const friendReq = await api(owner.context, 'POST', '/api/friends/request', {
    username: member.username,
  });
  assert.ok([200, 201].includes(friendReq.status), `friend request: ${JSON.stringify(friendReq.body)}`);
  const friendAccept = await api(member.context, 'POST', '/api/friends/accept', {
    userId: owner.user.id,
  });
  assert.ok([200, 201].includes(friendAccept.status), `friend accept: ${JSON.stringify(friendAccept.body)}`);
  const dmRes = await api(owner.context, 'POST', '/api/dms', { userId: member.user.id });
  assert.ok([200, 201].includes(dmRes.status), `open DM: ${JSON.stringify(dmRes.body)}`);
  const dmId = dmRes.body?.dm?.id;
  assert.ok(dmId, 'DM id');
  await reload(ownerPage);
  await reload(memberPage);
  for (const page of [ownerPage, memberPage]) {
    await page.locator('[data-view-dms]').first().click();
    await page.locator(`[data-dm-id="${dmId}"]`).first().waitFor({ state: 'visible', timeout: 20000 });
    await page.locator(`[data-dm-id="${dmId}"]`).first().click();
    await page.locator(`[data-dm-call="${dmId}"]`).waitFor({ state: 'visible', timeout: 20000 });
  }
  await ownerPage.evaluate(() => {
    window.__sfuTokenCalls = [];
  });
  await memberPage.evaluate(() => {
    window.__sfuTokenCalls = [];
  });
  await ownerPage.locator(`[data-dm-call="${dmId}"]`).click();
  await waitJoined(ownerPage);
  const acceptCall = memberPage.locator(`[data-call-accept="${dmId}"]`);
  if (await until(async () => (await acceptCall.count()) > 0, 5000, 150)) {
    await acceptCall.click();
  } else {
    await memberPage.locator(`[data-dm-call="${dmId}"]`).click();
  }
  await waitJoined(memberPage);
  note(await waitSfu(ownerPage), 'DM caller uses SFU');
  note(await waitSfu(memberPage), 'DM callee uses SFU');
  const dmOwnerTokens = await tokenCalls(ownerPage);
  const dmMemberTokens = await tokenCalls(memberPage);
  note(
    dmOwnerTokens.some((call) => call.status === 200 && call.url.includes(`/dms/${dmId}/call/sfu-token`)),
    'DM caller requested DM SFU token',
    JSON.stringify(dmOwnerTokens),
  );
  note(
    dmMemberTokens.some((call) => call.status === 200 && call.url.includes(`/dms/${dmId}/call/sfu-token`)),
    'DM callee requested DM SFU token',
    JSON.stringify(dmMemberTokens),
  );
  note((await sampleAudible(ownerPage)).ok, 'DM caller hears the SFU tone');
  note((await sampleAudible(memberPage)).ok, 'DM callee hears the SFU tone');
  for (const page of [ownerPage, memberPage]) {
    await page.evaluate(() => document.querySelector('[data-voice-panel] [data-voice-leave]')?.click());
  }
  await until(async () =>
    (await ownerPage.locator('[data-voice-panel] [data-voice-leave]').count()) === 0 &&
    (await memberPage.locator('[data-voice-panel] [data-voice-leave]').count()) === 0,
  15000,
  );

  // Hangout call uses SFU.
  const hangoutRes = await api(owner.context, 'POST', '/api/hangouts', {
    name: 'Hangout Live',
    memberIds: [member.user.id],
  });
  assert.equal(hangoutRes.status, 201, `create hangout: ${JSON.stringify(hangoutRes.body)}`);
  const hangoutId = hangoutRes.body?.hangout?.id;
  assert.ok(hangoutId, 'hangout id');
  await reload(ownerPage);
  await reload(memberPage);
  for (const page of [ownerPage, memberPage]) {
    await page.locator('[data-view-hangouts]').first().click();
    await page.locator(`[data-hangout-id="${hangoutId}"]`).first().waitFor({ state: 'visible', timeout: 20000 });
    await page.locator(`[data-hangout-id="${hangoutId}"]`).first().click();
    await page.locator(`[data-voice-join="hangout:${hangoutId}"]`).first().waitFor({ state: 'visible', timeout: 20000 });
    await page.evaluate(() => {
      window.__sfuTokenCalls = [];
    });
  }
  await ownerPage.locator(`[data-voice-join="hangout:${hangoutId}"]`).first().click();
  await waitJoined(ownerPage);
  await memberPage.locator(`[data-voice-join="hangout:${hangoutId}"]`).first().click();
  await waitJoined(memberPage);
  note(await waitSfu(ownerPage), 'hangout caller uses SFU');
  note(await waitSfu(memberPage), 'hangout member uses SFU');
  const hangoutOwnerTokens = await tokenCalls(ownerPage);
  const hangoutMemberTokens = await tokenCalls(memberPage);
  note(
    hangoutOwnerTokens.some((call) => call.status === 200 && call.url.includes(`/hangouts/${hangoutId}/call/sfu-token`)),
    'hangout caller requested hangout SFU token',
    JSON.stringify(hangoutOwnerTokens),
  );
  note(
    hangoutMemberTokens.some((call) => call.status === 200 && call.url.includes(`/hangouts/${hangoutId}/call/sfu-token`)),
    'hangout member requested hangout SFU token',
    JSON.stringify(hangoutMemberTokens),
  );
  note((await sampleAudible(ownerPage)).ok, 'hangout caller hears the SFU tone');
  note((await sampleAudible(memberPage)).ok, 'hangout member hears the SFU tone');
  await ownerPage.locator('[data-voice-panel] [data-voice-leave]').click();
  await memberPage.locator('[data-voice-panel] [data-voice-leave]').click();

  // Channel delete calls DeleteRoom on LiveKit.
  const tempRes = await api(owner.context, 'POST', `/api/guilds/${guild.id}/channels`, {
    name: 'Temp Delete',
    type: 'voice',
  });
  assert.equal(tempRes.status, 201, `temp voice channel: ${JSON.stringify(tempRes.body)}`);
  const tempId = tempRes.body.channel.id;
  await selectGuildChannel(ownerPage, guild.id, tempId, 'Temp Delete');
  await selectGuildChannel(memberPage, guild.id, tempId, 'Temp Delete');
  await ownerPage.locator(`[data-voice-panel] [data-voice-join="${tempId}"]`).click();
  await waitJoined(ownerPage);
  await memberPage.locator(`[data-voice-panel] [data-voice-join="${tempId}"]`).click();
  await waitJoined(memberPage);
  await until(async () => (await listRooms()).some((room) => room.name === `channel:${tempId}`), 15000);
  note(
    (await listRooms()).some((room) => room.name === `channel:${tempId}`),
    'temporary voice room exists on LiveKit before delete',
  );
  const deleted = await api(owner.context, 'DELETE', `/api/channels/${tempId}`);
  note([200, 204].includes(deleted.status), 'owner deletes active voice channel', String(deleted.status));
  const roomDeleted = await until(
    async () => !(await listRooms()).some((room) => room.name === `channel:${tempId}`),
    15000,
  );
  let deleteDiag = '';
  if (!roomDeleted) {
    const left = await listRooms();
    const lkDiag = livekit
      .getLog()
      .split(/\r?\n/)
      .filter((line) => /DeleteRoom|RoomService\.RemoveParticipant|sfu webhook/i.test(line) || line.includes(tempId))
      .slice(-12)
      .join(' | ');
    deleteDiag = JSON.stringify({ rooms: left.map((room) => room.name), lkDiag });
  }
  note(roomDeleted, 'channel delete calls LiveKit DeleteRoom', deleteDiag);
  note(
    await until(async () => (await ownerPage.locator('[data-voice-panel] [data-voice-mute]').count()) === 0, 15000),
    'deleted channel clears owner voice UI',
  );

  // Mesh fallback when the token route is unavailable.
  const offlineToken = (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'SFU calls are not enabled on this server.' }),
    });
  await owner.context.route('**/sfu-token', offlineToken);
  await member.context.route('**/sfu-token', offlineToken);
  await selectGuildChannel(ownerPage, guild.id, voiceId, 'Voice Live');
  await selectGuildChannel(memberPage, guild.id, voiceId, 'Voice Live');
  await ownerPage.locator(`[data-voice-panel] [data-voice-join="${voiceId}"]`).click();
  await waitJoined(ownerPage);
  await memberPage.locator(`[data-voice-panel] [data-voice-join="${voiceId}"]`).click();
  await waitJoined(memberPage);
  await sleep(1800);
  note((await sfuChip(ownerPage).count()) === 0, 'owner SFU chip hidden on token 503');
  note((await sfuChip(memberPage).count()) === 0, 'member SFU chip hidden on token 503');
  let ownerFallback = [];
  const ownerFallbackOk = await until(async () => {
    ownerFallback = await measurePeers(ownerPage, 1200);
    return ownerFallback.some((entry) => !entry.livekit && entry.state === 'connected' && entry.inboundAudio > 0);
  }, 20000, 1000);
  note(ownerFallbackOk, 'owner falls back to mesh audio', JSON.stringify(ownerFallback));
  let memberFallback = [];
  const memberFallbackOk = await until(async () => {
    memberFallback = await measurePeers(memberPage, 1200);
    return memberFallback.some((entry) => !entry.livekit && entry.state === 'connected' && entry.inboundAudio > 0);
  }, 20000, 1000);
  note(memberFallbackOk, 'member falls back to mesh audio', JSON.stringify(memberFallback));

  // LiveKit admin call log checks (server issued Twirp requests).
  const lkLog = livekit.getLog();
  for (const method of ['UpdateParticipant', 'RemoveParticipant', 'DeleteRoom']) {
    note(lkLog.includes(method), `LiveKit received Rust Twirp ${method}`);
  }
  console.log(`rust SFU live check passed (${checks} checks)`);
} catch (error) {
  failed = true;
  console.error('rust SFU live check failed:', error instanceof Error ? error.stack : error);
  if (serverLog) console.error('Rust server log tail:\n' + serverLog.slice(-3000));
  if (livekit) {
    const log = livekit.getLog();
    const lines = log.split(/\r?\n/).filter((line) => /error|warn|twirp|webhook|UpdateParticipant|RemoveParticipant|DeleteRoom/i.test(line));
    console.error('LiveKit log tail:\n' + lines.slice(-40).join('\n'));
  }
} finally {
  for (const context of allContexts) {
    await context.close().catch(() => undefined);
  }
  await browser?.close().catch(() => undefined);
  if (server?.child && server.child.exitCode === null) {
    server.child.kill();
    await sleep(300);
  }
  await stopLiveKit();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}
process.exit(failed ? 1 : 0);
