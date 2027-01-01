// Browser rehearsal for the Rust web client: sound tones, microphone test,
// voice join with hold-to-talk, report dialog/history and operator handling.
//
// Local mode (throwaway Postgres database + built Rust server):
//   DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres \
//   node scripts/checks/rust-rehearsal-browser.mjs
//
// Existing isolated server (for the Fly rehearsal, with COVE_EMAIL_DEBUG=1):
//   COVE_REHEARSAL_BASE=https://example.fly.dev \
//   COVE_REHEARSAL_OPERATOR_USER=... COVE_REHEARSAL_OPERATOR_PASSWORD=... \
//   node scripts/checks/rust-rehearsal-browser.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, request } from 'playwright';
import pg from 'pg';
import { freePort } from './free-port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PASSWORD = 'Cove-rehearsal-browser-2026';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;

function note(message) {
  checks += 1;
  console.log(`ok ${checks} - ${message}`);
}

async function until(fn, timeout = 45000, step = 150) {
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

async function registerUser(base, username, displayName) {
  const api = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const email = `${username}@example.test`;
  let response = await api.post('/api/auth/register', {
    data: { username, displayName, email, password: PASSWORD },
  });
  let body = await response.json();
  if (!response.ok()) {
    throw new Error(`register ${username} failed (${response.status()}): ${JSON.stringify(body)}`);
  }
  if (body.verify) {
    if (!body.debugCode) throw new Error(`no debug verification code for ${username}`);
    response = await api.post('/api/auth/verify-email', { data: { username, code: body.debugCode } });
    body = await response.json();
    if (!response.ok()) {
      throw new Error(`verify ${username} failed (${response.status()}): ${JSON.stringify(body)}`);
    }
  }
  const state = await api.storageState();
  await api.dispose().catch(() => undefined);
  return { state, username, email, displayName };
}

async function loginUser(base, username, password) {
  const api = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const response = await api.post('/api/auth/login', { data: { username, password } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok()) {
    await api.dispose().catch(() => undefined);
    throw new Error(`login ${username} failed (${response.status()}): ${JSON.stringify(body)}`);
  }
  const state = await api.storageState();
  await api.dispose().catch(() => undefined);
  return { state, username, displayName: username };
}

async function createThrowawayDatabase() {
  const databaseUrl = String(process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is not set for local mode.');
  const dbName = `cove_rust_rehearsal_${process.pid}_${Date.now().toString(36)}`;
  const testUrl = new URL(databaseUrl);
  testUrl.pathname = `/${dbName}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);
  return { admin, dbName, testUrl: testUrl.toString() };
}

async function startRustServer(testUrl, envOverrides = {}) {
  const name = process.platform === 'win32' ? 'cove-server.exe' : 'cove-server';
  const binary = path.join(ROOT, 'rust', 'target', 'debug', name);
  if (!fs.existsSync(binary)) {
    throw new Error(`Rust server binary not found: ${binary}. Run cargo build -p cove-server first.`);
  }
  const blockedPorts = new Set([1433, 1434, 1521, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
  let port;
  do {
    port = await freePort();
  } while (blockedPorts.has(port));
  const base = `http://127.0.0.1:${port}`;
  let log = '';
  const child = spawn(binary, [], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      HOST: '127.0.0.1',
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
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    log += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    log += String(chunk);
  });
  let ready = false;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/status`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* still starting */
    }
    await sleep(100);
  }
  if (!ready) {
    child.kill();
    throw new Error(`the Rust rehearsal server did not start:\n${log.slice(-3000)}`);
  }
  return { child, base, log: () => log };
}

async function stopAll(server, database) {
  if (server?.child && server.child.exitCode === null) {
    const exited = new Promise((resolve) => server.child.once('exit', resolve));
    server.child.kill('SIGTERM');
    await Promise.race([exited, sleep(2000)]);
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
  }
  if (database?.admin) {
    await database.admin
      .query(`DROP DATABASE IF EXISTS "${database.dbName}" WITH (FORCE)`)
      .catch(() => undefined);
    await database.admin.end().catch(() => undefined);
  }
}

async function attachPage(browser, base, user, label) {
  const context = await browser.newContext({
    baseURL: base,
    ...(user ? { storageState: user.state } : {}),
    viewport: { width: 1280, height: 900 },
  });
  await context.addInitScript(() => {
    window.__toneLog = [];
    window.__mediaRequests = [];
    const media = navigator.mediaDevices;
    if (media && media.getUserMedia) {
      const original = media.getUserMedia.bind(media);
      media.getUserMedia = async (constraints) => {
        try {
          window.__mediaRequests.push(JSON.parse(JSON.stringify(constraints || {})));
        } catch {
          window.__mediaRequests.push({});
        }
        return original(constraints);
      };
    }
    function MockAudioContext() {
      this.currentTime = 0;
      this.state = 'running';
      this.destination = {};
      this.resume = () => Promise.resolve();
      this.close = () => Promise.resolve();
      this.createOscillator = () => {
        let frequency = 0;
        const oscillator = {
          type: 'sine',
          connect() {},
          start() {},
          stop() {},
          frequency: {
            get value() {
              return frequency;
            },
            set value(value) {
              frequency = Number(value) || 0;
              window.__toneLog.push({ freq: frequency, at: Date.now() });
            },
          },
        };
        return oscillator;
      };
      this.createGain = () => ({
        gain: {
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      });
      this.createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
      this.createAnalyser = () => ({
        fftSize: 1024,
        smoothingTimeConstant: 0.4,
        connect() {},
        disconnect() {},
        getByteTimeDomainData(buffer) {
          for (let index = 0; index < buffer.length; index += 1) buffer[index] = 150;
        },
      });
    }
    window.AudioContext = MockAudioContext;
    window.webkitAudioContext = MockAudioContext;
  });
  await context.grantPermissions(['microphone']).catch(() => undefined);
  const page = await context.newPage();
  const errors = [];
  const opened = { context, page, errors, allowSfuUnavailable: false };
  page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      if (/favicon/i.test(text)) return;
      // Without LiveKit configured, joining voice gets a 503 from the SFU
      // token endpoint and the client falls back to mesh voice.
      if (opened.allowSfuUnavailable && /503/.test(text)) return;
      errors.push(`${label} console: ${text}`);
    }
  });
  return opened;
}

async function openApp(browser, base, user, label) {
  const opened = await attachPage(browser, base, user, label);
  await opened.page.goto('/app');
  await opened.page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
  await opened.page.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
  await opened.page.locator('[data-connection].online').waitFor({ state: 'visible', timeout: 30000 });
  return opened;
}

async function waitGuildName(page, name) {
  await page.waitForFunction(
    (wanted) => {
      const node = document.querySelector('[data-guild-name]');
      return Boolean(node && node.textContent.trim() === wanted);
    },
    name,
    { timeout: 45000 },
  );
}

async function waitChannelName(page, name) {
  await page.waitForFunction(
    (wanted) => {
      const node = document.querySelector('[data-chat-header] .chat-title h2');
      return Boolean(node && node.textContent.trim() === wanted);
    },
    name,
    { timeout: 45000 },
  );
}

async function openGuildModalReady(page) {
  const modal = page.locator('[data-guild-modal]');
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await modal.isHidden()) {
      await page.locator('.guild-header [data-open-guild-modal]').click();
      await modal.waitFor({ state: 'visible', timeout: 20000 });
    }
    if (await modal.locator('[data-guild-channel-create]').isVisible()) return modal;
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden', timeout: 20000 });
    await sleep(400);
  }
  throw new Error('server management controls never became visible');
}

async function selectChannel(page, name) {
  const row = page.locator('[data-channel-list] .channel-row').filter({ hasText: name }).first();
  await row.waitFor({ state: 'visible', timeout: 45000 });
  await row.click();
  await waitChannelName(page, name);
}

async function sendMessage(page, text) {
  await page.locator('[data-composer-input]').fill(text);
  await page.locator('[data-composer] [data-send-button]').click();
}

async function waitMessage(page, text, timeout = 45000) {
  const message = page.locator('.message').filter({ hasText: text }).first();
  await message.waitFor({ state: 'visible', timeout });
  return message;
}

async function toneFreqs(page) {
  return page.evaluate(() => (window.__toneLog || []).map((entry) => entry.freq));
}

async function clearTones(page) {
  await page.evaluate(() => {
    window.__toneLog = [];
  });
}

async function waitTone(page, frequency, timeout = 30000) {
  const ok = await until(async () => (await toneFreqs(page)).includes(frequency), timeout, 100);
  assert.ok(ok, `expected a ${frequency} Hz tone, saw ${JSON.stringify(await toneFreqs(page))}`);
}

async function openSettings(page) {
  const modal = page.locator('[data-settings-modal]');
  if (await modal.isHidden()) {
    await page.locator('[data-open-settings]').first().click();
    await modal.waitFor({ state: 'visible', timeout: 30000 });
  }
  return modal;
}

async function closeSettings(page) {
  const modal = page.locator('[data-settings-modal]');
  if (await modal.isVisible()) {
    await page.locator('[data-close-settings]').first().click();
    await modal.waitFor({ state: 'hidden', timeout: 30000 });
  }
}

async function main() {
  const remoteBase = String(process.env.COVE_REHEARSAL_BASE || '').trim().replace(/\/$/, '');
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const ownerName = `own_${suffix}`;
  const memberName = `mem_${suffix}`;
  const operatorUsername = remoteBase
    ? String(process.env.COVE_REHEARSAL_OPERATOR_USER || '').trim()
    : `op_${suffix}`;
  const operatorPassword = remoteBase
    ? String(process.env.COVE_REHEARSAL_OPERATOR_PASSWORD || '')
    : PASSWORD;
  let database = null;
  let server = null;
  let browser = null;
  let owner = null;
  let member = null;
  let admin = null;
  try {
    let base = remoteBase;
    if (base) {
      console.log(`remote rehearsal at ${base}`);
    } else {
      database = await createThrowawayDatabase();
      server = await startRustServer(database.testUrl, {
        OPERATOR_USERNAME: operatorUsername,
      });
      base = server.base;
      console.log(`local rehearsal at ${base}`);
    }

    const ownerUser = await registerUser(base, ownerName, `Owner ${suffix}`);
    const memberUser = await registerUser(base, memberName, `Member ${suffix}`);
    let operatorUser = null;
    if (operatorUsername && operatorPassword) {
      if (remoteBase) {
        operatorUser = await loginUser(base, operatorUsername, operatorPassword);
      } else {
        const opAccount = await registerUser(base, `opacct_${suffix}`, `Operator ${suffix}`);
        const opDb = new pg.Client({ connectionString: database.testUrl });
        await opDb.connect();
        try {
          await opDb.query('UPDATE users SET username = $1 WHERE username = $2', [
            operatorUsername,
            opAccount.username,
          ]);
        } finally {
          await opDb.end().catch(() => undefined);
        }
        operatorUser = { ...opAccount, username: operatorUsername };
      }
    }
    console.log(`accounts owner=${ownerName} member=${memberName} operator=${operatorUsername || 'none'}`);
    note('rehearsal accounts registered');

    browser = await chromium.launch({
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    });
    owner = await openApp(browser, base, ownerUser, 'owner');
    const ownerPage = owner.page;

    const serverName = `Rehearsal ${suffix}`;
    const textChannel = `tones-${suffix}`;
    const voiceChannel = `voice-${suffix}`;
    const modal = ownerPage.locator('[data-guild-modal]');
    await ownerPage.locator('[data-guild-rail] [data-open-guild-modal]').click();
    await modal.waitFor({ state: 'visible', timeout: 30000 });
    await modal.locator('[data-guild-create] input[name="name"]').fill(serverName);
    await modal.locator('[data-guild-create] button[type="submit"]').click();
    await modal.waitFor({ state: 'hidden', timeout: 45000 });
    await waitGuildName(ownerPage, serverName);
    await waitChannelName(ownerPage, 'welcome');
    for (const [type, name] of [
      ['text', textChannel],
      ['voice', voiceChannel],
    ]) {
      const channelModal = await openGuildModalReady(ownerPage);
      await channelModal.locator('[data-guild-channel-create] select[name="type"]').selectOption(type);
      await channelModal.locator('[data-guild-channel-create] input[name="name"]').fill(name);
      await channelModal.locator('[data-guild-channel-create] button[type="submit"]').click();
      await channelModal.waitFor({ state: 'hidden', timeout: 45000 });
      await waitChannelName(ownerPage, name);
    }
    note('owner created a rehearsal server with text and voice channels');

    // Settings sound list: Play sends the expected tone frequencies, and the
    // master switch plus per-sound checkboxes stop Play.
    await openSettings(ownerPage);
    await ownerPage.locator('[data-settings-tab="notifications"]').click();
    await ownerPage.locator('[data-settings-sound-list] [data-settings-sound-play="message"]').waitFor({ timeout: 30000 });
    await clearTones(ownerPage);
    await ownerPage.locator('[data-settings-sound-list] [data-settings-sound-play="message"]').click();
    await waitTone(ownerPage, 660);
    await ownerPage.locator('[data-settings-sound-play="dm"]').click();
    await waitTone(ownerPage, 720);
    await ownerPage.locator('[data-settings-sound-play="mention"]').click();
    await waitTone(ownerPage, 880);
    const beforeMentionOff = (await toneFreqs(ownerPage)).length;
    await ownerPage.locator('[data-settings-sound="mention"]').uncheck();
    await ownerPage.locator('[data-settings-sound-play="mention"]').click();
    await sleep(150);
    assert.equal((await toneFreqs(ownerPage)).length, beforeMentionOff, 'mention sound off blocks its Play button');
    await ownerPage.locator('[data-settings-sound="mention"]').check();
    const beforeMasterOff = (await toneFreqs(ownerPage)).length;
    await ownerPage.locator('[data-settings-sounds-master]').uncheck();
    assert.ok(await ownerPage.locator('[data-settings-sound="message"]').isDisabled(), 'sound checkboxes disable with master off');
    await ownerPage.locator('[data-settings-sound-play="message"]').click();
    await sleep(150);
    assert.equal((await toneFreqs(ownerPage)).length, beforeMasterOff, 'master sound switch blocks Play');
    await ownerPage.locator('[data-settings-sounds-master]').check();
    assert.ok(!(await ownerPage.locator('[data-settings-sound="message"]').isDisabled()), 'sound checkboxes enable with master on');
    note('settings plays 660/720/880 Hz tones and obeys master and per-sound switches');

    // Microphone test with the fake media device, then voice preferences.
    await ownerPage.locator('[data-settings-tab="account"]').click();
    await ownerPage.locator('[data-settings-mic-start]').click();
    await ownerPage.locator('[data-settings-mic-status]').filter({ hasText: 'Good. Your voice comes through.' }).waitFor({
      state: 'visible',
      timeout: 30000,
    });
    const meterValue = Number(await ownerPage.locator('[data-settings-mic-meter]').getAttribute('aria-valuenow'));
    assert.ok(meterValue > 0, `microphone meter should show a level, got ${meterValue}`);
    await ownerPage.locator('[data-settings-mic-start]').filter({ hasText: 'Stop test' }).click();
    await ownerPage.locator('[data-settings-mic-start]').filter({ hasText: 'Start test' }).waitFor({ state: 'visible', timeout: 30000 });
    await ownerPage.locator('[data-settings-voice-ptt]').check();
    await ownerPage.locator('[data-settings-voice-bitrate]').selectOption('48');
    const voicePrefs = await ownerPage.evaluate(() => ({
      ptt: localStorage.getItem('cove.voice.ptt'),
      bitrate: localStorage.getItem('cove.voice.bitrate'),
    }));
    assert.equal(voicePrefs.ptt, 'on', 'hold-to-talk preference saved');
    assert.equal(voicePrefs.bitrate, '48', 'voice bitrate preference saved');
    note('microphone test meter responds and voice settings are saved');

    // Invite and join the member, then test live tones and voice presence.
    await closeSettings(ownerPage);
    const inviteModal = await openGuildModalReady(ownerPage);
    await inviteModal.locator('[data-guild-share-invite]').click();
    await inviteModal.locator('[data-guild-invite-result]').waitFor({ state: 'visible', timeout: 30000 });
    const inviteLink = await inviteModal.locator('[data-guild-invite-link]').inputValue();
    const inviteMatch = inviteLink.match(/\/invite\/([0-9a-f]{16})$/);
    assert.ok(inviteMatch, `invite link shape: ${inviteLink}`);
    await ownerPage.keyboard.press('Escape');
    await inviteModal.waitFor({ state: 'hidden', timeout: 30000 });

    member = await attachPage(browser, base, memberUser, 'member');
    const memberPage = member.page;
    await memberPage.goto(inviteLink);
    await memberPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await memberPage.locator('[data-connection].online').waitFor({ state: 'visible', timeout: 30000 });
    const memberModal = memberPage.locator('[data-guild-modal]');
    if (await memberModal.isVisible()) {
      await memberModal.locator('[data-guild-join] button[type="submit"]').click();
      await memberModal.waitFor({ state: 'hidden', timeout: 45000 });
    }
    await waitGuildName(memberPage, serverName);
    await selectChannel(ownerPage, textChannel);
    await selectChannel(memberPage, textChannel);

    await clearTones(ownerPage);
    await sendMessage(memberPage, `tone check ${suffix}`);
    await waitMessage(ownerPage, `tone check ${suffix}`);
    await waitTone(ownerPage, 660);
    await clearTones(ownerPage);
    await sendMessage(memberPage, `@${ownerName} mention check ${suffix}`);
    await waitMessage(ownerPage, `mention check ${suffix}`);
    await waitTone(ownerPage, 880);
    note('incoming channel and mention messages play their 660/880 Hz tones');

    // Voice: owner joins with PTT prefs, holds Space to unmute, then member
    // joins and both see each other before member leaves.
    const voiceRow = ownerPage.locator('[data-channel-list] .channel-row').filter({ hasText: voiceChannel }).first();
    await voiceRow.click();
    const ownerJoin = ownerPage.locator('[data-voice-panel] [data-voice-join]');
    await ownerJoin.waitFor({ state: 'visible', timeout: 30000 });
    await ownerPage.evaluate(() => {
      window.__mediaRequests = [];
    });
    owner.allowSfuUnavailable = true;
    await ownerJoin.click();
    await ownerPage.locator('[data-voice-mute]').waitFor({ state: 'visible', timeout: 45000 });
    await until(async () => (await ownerPage.evaluate(() => (window.__mediaRequests || []).length)) > 0, 15000);
    const voiceMedia = await ownerPage.evaluate(() => window.__mediaRequests || []);
    assert.ok(voiceMedia.length > 0, 'voice join requested local media');
    const audioConstraints = (voiceMedia[voiceMedia.length - 1] || {}).audio || {};
    assert.equal(audioConstraints.echoCancellation, true, 'voice join uses echo cancellation');
    assert.equal(audioConstraints.autoGainControl, true, 'voice join uses automatic gain');
    assert.equal(audioConstraints.noiseSuppression, true, 'voice join uses noise suppression');
    const muteButton = ownerPage.locator('[data-voice-mute]');
    await ownerPage.keyboard.down('Space');
    await muteButton.filter({ hasText: 'Mute' }).waitFor({ state: 'visible', timeout: 20000 });
    await ownerPage.keyboard.up('Space');
    await muteButton.filter({ hasText: 'Unmute' }).waitFor({ state: 'visible', timeout: 20000 });
    assert.equal(await muteButton.getAttribute('aria-pressed'), 'true', 'releasing Space mutes');
    await ownerPage.keyboard.down('Space');
    await muteButton.filter({ hasText: 'Mute' }).waitFor({ state: 'visible', timeout: 20000 });
    assert.equal(await muteButton.getAttribute('aria-pressed'), 'false', 'holding Space unmutes');
    await ownerPage.keyboard.up('Space');
    await muteButton.filter({ hasText: 'Unmute' }).waitFor({ state: 'visible', timeout: 20000 });

    const memberVoiceRow = memberPage.locator('[data-channel-list] .channel-row').filter({ hasText: voiceChannel }).first();
    await memberVoiceRow.click();
    member.allowSfuUnavailable = true;
    await memberPage.locator('[data-voice-panel] [data-voice-join]').click();
    await memberPage.locator('[data-voice-mute]').waitFor({ state: 'visible', timeout: 45000 });
    await until(
      async () => (await ownerPage.locator('[data-voice-panel] [data-voice-user]').count()) >= 2,
      15000,
    );
    const ownerPanelText = await ownerPage.locator('[data-voice-panel]').textContent();
    assert.ok(ownerPanelText.includes(`Member ${suffix}`), 'owner sees member in voice');
    const memberPanelText = await memberPage.locator('[data-voice-panel]').textContent();
    assert.ok(memberPanelText.includes(`Owner ${suffix}`), 'member sees owner in voice');
    await memberPage.locator('[data-voice-panel] [data-voice-leave]').click();
    await until(
      async () => (await ownerPage.locator('[data-voice-panel] [data-voice-user]').count()) === 1,
      10000,
    );
    await ownerPage.locator('[data-voice-panel] [data-voice-leave]').click();
    await ownerPage.locator('[data-voice-panel] [data-voice-join]').waitFor({ state: 'visible', timeout: 30000 });
    note('voice join uses fake mic, PTT mutes/unmutes with Space, and two users see each other');

    // User report dialog, report history in Privacy, and operator handling.
    await selectChannel(ownerPage, textChannel);
    await selectChannel(memberPage, textChannel);
    const reportText = `report target ${suffix}`;
    await sendMessage(memberPage, reportText);
    const reportedMessage = await waitMessage(ownerPage, reportText);
    await reportedMessage.hover();
    await reportedMessage.locator('[data-report-message]').click();
    const reportModal = ownerPage.locator('[data-report-modal]');
    await reportModal.waitFor({ state: 'visible', timeout: 30000 });
    const reportLabel = await reportModal.locator('[data-report-label]').textContent();
    assert.ok(reportLabel.includes('this message') && reportLabel.includes('private'), 'report dialog explains the private message report');
    await reportModal.locator('[data-report-reason]').selectOption('harassment');
    await reportModal.locator('[data-report-note]').fill(`Browser rehearsal report ${suffix}`);
    await reportModal.locator('[data-report-submit]').click();
    await reportModal.waitFor({ state: 'hidden', timeout: 30000 });
    await ownerPage.locator('[data-toast-stack]').filter({ hasText: 'Report sent' }).waitFor({ state: 'visible', timeout: 30000 });
    await openSettings(ownerPage);
    await ownerPage.locator('[data-settings-tab="privacy"]').click();
    await ownerPage.locator('[data-settings-reports]').filter({ hasText: 'Harassment or bullying' }).waitFor({
      state: 'visible',
      timeout: 30000,
    });
    assert.ok(
      (await ownerPage.locator('[data-settings-reports]').textContent()).includes('Received'),
      'report history shows the received status',
    );
    await closeSettings(ownerPage);
    note('report dialog sends a report and Privacy shows report history');

    if (operatorUser) {
      admin = await attachPage(browser, base, operatorUser, 'admin');
      const adminPage = admin.page;
      adminPage.on('dialog', (dialog) => dialog.accept());
      await adminPage.goto('/admin');
      await adminPage.locator('[data-admin-page]').waitFor({ state: 'visible', timeout: 45000 });
      const reportsPanel = adminPage.locator('[data-admin-panel="reports"]');
      const reportNote = `Browser rehearsal report ${suffix}`;
      await reportsPanel.locator('.admin-card').filter({ hasText: reportNote }).waitFor({ state: 'visible', timeout: 45000 });
      const card = reportsPanel.locator('.admin-card').filter({ hasText: reportNote }).first();
      await card.getByRole('button', { name: 'Mark handled' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'Report marked handled.' }).waitFor({ state: 'visible', timeout: 30000 });
      await card.locator('textarea').fill('Handled in the rehearsal.');
      await card.getByRole('button', { name: 'Save note' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'Private note saved.' }).waitFor({ state: 'visible', timeout: 30000 });
      await card.getByRole('button', { name: 'Delete message' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'The reported message was deleted for everyone.' }).waitFor({ state: 'visible', timeout: 30000 });
      await card.locator('.admin-muted').filter({ hasText: 'Message removed' }).waitFor({ state: 'visible', timeout: 30000 });
      const ownerApi = await request.newContext({ baseURL: base, storageState: ownerUser.state, extraHTTPHeaders: { origin: base } });
      const operatorApi = await request.newContext({ baseURL: base, storageState: operatorUser.state, extraHTTPHeaders: { origin: base } });
      try {
        const response = await operatorApi.get('/api/admin/users.csv');
        assert.equal(response.status(), 200, 'operator can download the people CSV');
        assert.ok(String(response.headers()['content-type'] || '').includes('text/csv'), 'people CSV content type');
        const csv = await response.text();
        assert.ok(csv.includes(memberName), 'people CSV lists the member');
        const channelId = await ownerPage.locator('[data-channel-list] .channel-row.active').getAttribute('data-channel-id');
        const messagesResponse = await ownerApi.get(`/api/channels/${channelId}/messages`);
        assert.ok(messagesResponse.ok(), 'owner can read channel messages after deletion');
        const messagesBody = await messagesResponse.json();
        const list = Array.isArray(messagesBody.messages) ? messagesBody.messages : [];
        assert.ok(!list.some((message) => String(message.content || '').includes(reportText)), 'reported message was deleted for everyone');
      } finally {
        await ownerApi.dispose().catch(() => undefined);
        await operatorApi.dispose().catch(() => undefined);
      }
      assert.deepEqual(admin.errors, [], `operator browser errors: ${admin.errors.join('; ')}`);
      note('operator marks the report handled, saves a note, deletes the message and downloads users CSV');
    } else {
      console.log('skip - operator credentials not set, admin report handling not checked');
    }

    assert.deepEqual(owner.errors, [], `owner browser errors: ${owner.errors.join('; ')}`);
    assert.deepEqual(member.errors, [], `member browser errors: ${member.errors.join('; ')}`);
    note('no browser page errors in any session');
    console.log(`rust rehearsal browser check passed (${checks} checks)`);
  } finally {
    if (owner?.context) await owner.context.close().catch(() => undefined);
    if (member?.context) await member.context.close().catch(() => undefined);
    if (admin?.context) await admin.context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    await stopAll(server, database);
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
