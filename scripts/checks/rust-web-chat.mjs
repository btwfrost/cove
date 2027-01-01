// Committed Playwright check for the Rust web client's chat and server flows.
//
// Creates a throwaway Postgres database, starts the built Rust server, opens
// real browser sessions, and checks:
// - creating, renaming, inviting to, joining, and leaving a server;
// - a new account keeping the invite through register and verify-email;
// - hiding rename, channel and invite controls from members without permission;
// - creating a channel, setting/clearing slow mode in channel settings, and
//   sending messages between two users;
// - reactions, inline replies, threads with draft preservation, pins, saved
//   messages, search and jump, and older-history backfill;
// - polls created through the UI, live public counts for both users, private
//   vote state, vote removal, and a second vote;
// - forwarding a message to another channel through the picker and its
//   forwarded-from label;
// - the notification inbox with mentions, replies, friend requests and unread
//   channels, including mark-all-read and channel navigation;
// - public guest pages, the support-to-donate redirect and the contact form,
//   plus signed-in `/` opening the app;
// - account settings: email change with debug code, recovery codes, two-factor
//   setup entry, a second session and sign-out-others, background upload/dim/
//   remove, export link and account deletion;
// - server settings: Overview, Roles, Emoji, Stickers, Soundboard, Onboarding,
//   Welcome, Webhooks, Members, Events, AutoMod, Bans, Audit log, Invites and
//   Danger zone, including role edit/reorder/show-separately, member search,
//   nickname, timeout/clear, ban reason, ownership transfer, server icon and
//   banner upload/removal, AutoMod CRUD and blocking, soundboard playback,
//   mail invite send through a local mock, the
//   member onboarding gate, welcome screen on join with channel links,
//   live member/event updates, message retention controls, the onboarding
//   review queue, invite rotation, leave and server delete, and permission
//   controls.
//
// Run locally with a local test database:
//   DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres \
//   node scripts/checks/rust-web-chat.mjs
// A remote database needs COVE_UI_TEST=1 so a stray environment cannot create
// or drop a database on a live site by accident.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, request } from 'playwright';
import pg from 'pg';
import { freePort } from './free-port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCAL = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/;
const PASSWORD = 'Cove-rust-web-check-2026';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;

function localDateTime(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function tinyWav() {
  const samples = 800;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples, 40);
  return Buffer.concat([header, Buffer.alloc(samples, 128)]);
}

function note(message) {
  checks += 1;
  console.log(`ok ${checks} - ${message}`);
}

function serverBinary() {
  const name = process.platform === 'win32' ? 'cove-server.exe' : 'cove-server';
  return path.join(ROOT, 'rust', 'target', 'debug', name);
}

async function createThrowawayDatabase() {
  const databaseUrl = String(process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL is not set. Set DATABASE_URL to a local test Postgres.',
    );
  }
  if (!LOCAL.test(databaseUrl) && process.env.COVE_UI_TEST !== '1') {
    throw new Error(
      'DATABASE_URL is not local. Set COVE_UI_TEST=1 to allow a throwaway check database there.',
    );
  }
  const dbName = `cove_rust_web_${process.pid}_${Date.now().toString(36)}`;
  const testUrl = new URL(databaseUrl);
  testUrl.pathname = `/${dbName}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);
  return { admin, dbName, testUrl: testUrl.toString() };
}

async function startMailMock() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      requests.push({ method: req.method || '', url: req.url || '', headers: req.headers, raw, body });
      res.setHeader('content-type', 'application/json');
      const url = req.url || '';
      if (url.endsWith('/smtp/email')) {
        res.statusCode = 201;
        res.end(JSON.stringify({ messageId: 'mock-mail' }));
      } else if (url.endsWith('/senders')) {
        res.statusCode = 200;
        res.end(JSON.stringify({ senders: [{ email: 'no-reply@example.test', active: true }] }));
      } else if (url.endsWith('/senders/domains')) {
        res.statusCode = 200;
        res.end(JSON.stringify({ domains: [] }));
      } else {
        res.statusCode = 200;
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    requests,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startRustServer(testUrl, envOverrides = {}) {
  const binary = serverBinary();
  if (!fs.existsSync(binary)) {
    throw new Error(`Rust server binary not found: ${binary}. Run cargo build -p cove-server first.`);
  }
  // Fetch and browsers refuse these ports even when Windows returns them as free.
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
  child.on('error', (error) => {
    log += `spawn error: ${error.message}\n`;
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
    throw new Error(`the Rust check server did not start:\n${log.slice(-3000)}`);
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

async function registerUser(base, username, displayName, mailMock = null) {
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
    let code = body.debugCode;
    if (!code && mailMock) {
      for (let index = mailMock.requests.length - 1; index >= 0; index -= 1) {
        const sent = mailMock.requests[index];
        if (!sent.url.endsWith('/smtp/email') || !sent.body) continue;
        const to = Array.isArray(sent.body.to) ? sent.body.to : [];
        if (!to.some((entry) => String(entry.email || '').toLowerCase() === email)) continue;
        const text = `${sent.body.textContent || ''} ${sent.body.htmlContent || ''}`;
        const match = text.match(/\b(\d{6})\b/);
        if (match) code = match[1];
        break;
      }
    }
    if (!code) throw new Error(`no verification code for ${username}`);
    response = await api.post('/api/auth/verify-email', {
      data: { username, code },
    });
    body = await response.json();
    if (!response.ok()) {
      throw new Error(`verify ${username} failed (${response.status()}): ${JSON.stringify(body)}`);
    }
  }
  const state = await api.storageState();
  await api.dispose().catch(() => undefined);
  return { state, username, email, displayName };
}

async function attachPage(browser, base, user, label) {
  const context = await browser.newContext({
    baseURL: base,
    ...(user ? { storageState: user.state } : {}),
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const errors = [];
  const expectedConsole = [];
  page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      const source = message.location().url || '';
      if (/favicon/i.test(text)) return;
      // A signed-out invite link intentionally probes /api/bootstrap once and
      // is sent to the login page before the invite is joined.
      if (text.includes('401') && source.includes('/api/bootstrap')) return;
      const expectedIndex = expectedConsole.findIndex((pattern) => pattern.test(text));
      if (expectedIndex !== -1) {
        expectedConsole.splice(expectedIndex, 1);
        return;
      }
      errors.push(`${label} console: ${text}`);
    }
  });
  return {
    context,
    page,
    errors,
    expectConsoleError(pattern) {
      expectedConsole.push(pattern);
    },
  };
}

async function newPage(browser, base, user, label) {
  const opened = await attachPage(browser, base, user, label);
  await opened.page.goto('/app');
  await opened.page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
  await opened.page.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
  return opened;
}

async function waitGuildName(page, name) {
  await page.waitForFunction(
    (wanted) => {
      const node = document.querySelector('[data-guild-name]');
      return Boolean(node && node.textContent.trim() === wanted);
    },
    name,
    { timeout: 15000 },
  );
}

async function waitChannelName(page, name) {
  await page.waitForFunction(
    (wanted) => {
      const node = document.querySelector('[data-chat-header] .chat-title h2');
      return Boolean(node && node.textContent.trim() === wanted);
    },
    name,
    { timeout: 15000 },
  );
}

async function openGuildModal(page) {
  const modal = page.locator('[data-guild-modal]');
  if (await modal.isHidden()) {
    await page.locator('.guild-header [data-open-guild-modal]').click();
    await modal.waitFor({ state: 'visible', timeout: 10000 });
  }
  return modal;
}

async function openGuildModalFromRail(page) {
  const modal = page.locator('[data-guild-modal]');
  await page.locator('[data-guild-rail] [data-open-guild-modal]').click();
  await modal.waitFor({ state: 'visible', timeout: 10000 });
  return modal;
}

async function selectTextChannel(page, channelName) {
  const row = page.locator('[data-channel-list] .channel-row').filter({ hasText: channelName }).first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
  await waitChannelName(page, channelName);
}

async function sendMessage(page, text) {
  await page.locator('[data-composer-input]').fill(text);
  await page.locator('[data-composer] [data-send-button]').click();
}

async function waitMessage(page, text, timeout = 15000) {
  const message = page.locator('.message').filter({ hasText: text }).first();
  await message.waitFor({ state: 'visible', timeout });
  return message;
}

async function until(fn, timeout = 15000, step = 150) {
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

async function main() {
  const database = await createThrowawayDatabase();
  let server = null;
  let browser = null;
  let owner = null;
  let member = null;
  let restricted = null;
  let newcomer = null;
  let gate = null;
  try {
    const suffix = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-8);
    // Reserve a throwaway operator name; the matching account is created by
    // registering another name and renaming it in the throwaway database.
    const operatorUsername = `op_${suffix}`;
    server = await startRustServer(database.testUrl, {
      OPERATOR_USERNAME: operatorUsername,
    });
    const base = server.base;
    const ownerUser = await registerUser(base, `own_${suffix}`, 'Owner Check');
    const memberUser = await registerUser(base, `mem_${suffix}`, 'Member Check');
    note('two test accounts registered on the Rust server');

    browser = await chromium.launch();
    owner = await newPage(browser, base, ownerUser, 'owner');
    const ownerPage = owner.page;

    // Create, rename, invite, and join a server through the Rust web UI.
    const serverName = `PW Server ${suffix}`;
    const renamedServer = `PW Server Renamed ${suffix}`;
    const channelName = `pw-chat-${suffix}`;
    const modal = await openGuildModalFromRail(ownerPage);
    await modal.locator('[data-guild-create] input[name="name"]').fill(serverName);
    await modal.locator('[data-guild-create] button[type="submit"]').click();
    await modal.waitFor({ state: 'hidden', timeout: 15000 });
    await waitGuildName(ownerPage, serverName);
    await waitChannelName(ownerPage, 'welcome');
    note('owner created a server through the web UI');

    await openGuildModal(ownerPage);
    await modal.locator('[data-guild-channel-create] select[name="type"]').selectOption('text');
    await modal.locator('[data-guild-channel-create] input[name="name"]').fill(channelName);
    await modal.locator('[data-guild-channel-create] button[type="submit"]').click();
    await modal.waitFor({ state: 'hidden', timeout: 15000 });
    await waitChannelName(ownerPage, channelName);
    note('owner created a text channel through the web UI');

    const voiceChannelName = `pw-voice-${suffix}`;
    await openGuildModal(ownerPage);
    await modal.locator('[data-guild-channel-create] select[name="type"]').selectOption('voice');
    await modal.locator('[data-guild-channel-create] input[name="name"]').fill(voiceChannelName);
    await modal.locator('[data-guild-channel-create] button[type="submit"]').click();
    await modal.waitFor({ state: 'hidden', timeout: 15000 });
    await waitChannelName(ownerPage, voiceChannelName);
    assert.equal(
      await ownerPage.locator('[data-channel-list] .channel-row.active').getAttribute('data-channel-type'),
      'voice',
    );
    assert.ok(
      await ownerPage.locator('[data-open-channel-settings]').isHidden(),
      'voice channels have no slow mode control',
    );
    const forwardChannelName = `pw-forward-${suffix}`;
    await openGuildModal(ownerPage);
    await modal.locator('[data-guild-channel-create] select[name="type"]').selectOption('text');
    await modal.locator('[data-guild-channel-create] input[name="name"]').fill(forwardChannelName);
    await modal.locator('[data-guild-channel-create] button[type="submit"]').click();
    await modal.waitFor({ state: 'hidden', timeout: 15000 });
    await waitChannelName(ownerPage, forwardChannelName);
    note('owner created a second text channel as a forward target');

    await selectTextChannel(ownerPage, channelName);
    const channelId = await ownerPage.locator('.channel-row.active').getAttribute('data-channel-id');
    assert.ok(channelId, 'active channel id');
    note('owner created a voice channel and returned to the text channel');

    const readSlowmode = () =>
      ownerPage.evaluate(async (id) => {
        const response = await fetch(`/api/channels/${id}/slowmode`, { credentials: 'same-origin' });
        return (await response.json()).slowmodeSeconds;
      }, channelId);
    await ownerPage.locator('[data-open-channel-settings]').click();
    const channelSettings = ownerPage.locator('[data-channel-settings-modal]');
    await channelSettings.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await channelSettings.locator('[data-channel-settings-title]').textContent(), new RegExp(channelName));
    const slowSelect = channelSettings.locator('[data-channel-settings-slowmode]');
    await until(async () => slowSelect.isEnabled());
    assert.equal(await slowSelect.inputValue(), '0', 'slow mode starts off');
    await slowSelect.selectOption('5');
    await channelSettings.locator('[data-channel-settings-save]').click();
    await channelSettings.waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(await readSlowmode(), 5, 'slow mode is saved');
    await ownerPage.locator('[data-open-channel-settings]').click();
    await channelSettings.waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => slowSelect.isEnabled());
    assert.equal(await slowSelect.inputValue(), '5', 'slow mode is loaded back');
    await slowSelect.selectOption('0');
    await channelSettings.locator('[data-channel-settings-save]').click();
    await channelSettings.waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(await readSlowmode(), 0, 'slow mode is cleared');
    await ownerPage.route('**/api/channels/*/slowmode', async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Only admins can change channels.' }),
        });
      } else {
        await route.continue();
      }
    });
    await ownerPage.locator('[data-open-channel-settings]').click();
    await channelSettings.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(
      await ownerPage.evaluate(() =>
        Boolean(document.querySelector('[data-channel-settings-modal]')?.contains(document.activeElement)),
      ),
      true,
      'channel settings moves focus into the dialog',
    );
    await until(async () => slowSelect.isEnabled());
    await slowSelect.selectOption('10');
    owner.expectConsoleError(/status of 403/);
    await channelSettings.locator('[data-channel-settings-save]').click();
    await channelSettings
      .locator('[data-channel-settings-alert]')
      .filter({ hasText: 'Only admins can change channels.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await channelSettings.isVisible(), true, 'channel settings stays open on save error');
    assert.equal(await readSlowmode(), 0, 'failed slow mode save does not change the server');
    await ownerPage.unroute('**/api/channels/*/slowmode');
    await channelSettings.locator('[data-close-channel-settings]').first().click();
    await channelSettings.waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(
      await ownerPage.evaluate(() =>
        Boolean(
          document.activeElement &&
            document.activeElement.hasAttribute('data-open-channel-settings'),
        ),
      ),
      true,
      'cancelling channel settings returns focus to its button',
    );
    note('owner sets and clears slow mode in channel settings');

    await openGuildModal(ownerPage);
    await modal.locator('[data-guild-rename] input[name="name"]').fill(renamedServer);
    await modal.locator('[data-guild-rename] button[type="submit"]').click();
    await modal.locator('[data-guild-alert]').filter({ hasText: 'Server name saved.' }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await waitGuildName(ownerPage, renamedServer);
    assert.ok(
      await until(async () =>
        ownerPage
          .locator('[data-guild-rail] .guild-pill')
          .evaluateAll(
            (nodes, wanted) => nodes.some((node) => node.getAttribute('title') === wanted),
            renamedServer,
          ),
      ),
      'renamed server appears in the rail',
    );
    note('owner renamed the server through the web UI');

    await modal.locator('[data-guild-share-invite]').click();
    await modal.locator('[data-guild-invite-result]').waitFor({ state: 'visible', timeout: 10000 });
    const inviteLink = await modal.locator('[data-guild-invite-link]').inputValue();
    const inviteMatch = inviteLink.match(/\/invite\/([0-9a-f]{16})$/);
    assert.ok(inviteMatch, `invite link shape: ${inviteLink}`);
    assert.ok(inviteLink.startsWith(base), 'invite link uses the site origin');
    await ownerPage.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden', timeout: 10000 });
    note('owner created an invite link and closed the server dialog with Escape');

    // Open the copied invite link in a signed-out browser and sign in as the
    // second account; the login round trip must return to the join dialog.
    member = await attachPage(browser, base, null, 'member');
    const memberPage = member.page;
    await memberPage.goto(inviteLink);
    await memberPage
      .locator('[data-auth-form][data-auth-mode="login"]')
      .waitFor({ state: 'visible', timeout: 15000 });
    assert.match(memberPage.url(), /\/login\?next=/);
    await memberPage.locator('[data-auth-form] input[name="username"]').fill(memberUser.username);
    await memberPage.locator('[data-auth-form] input[name="password"]').fill(PASSWORD);
    await memberPage.locator('[data-auth-form] button[type="submit"]').click();
    await memberPage.waitForURL(
      (url) => url.pathname === '/app' && url.searchParams.get('invite') === inviteMatch[1],
      { timeout: 15000 },
    );
    await memberPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await memberPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    const memberModal = memberPage.locator('[data-guild-modal]');
    await memberModal.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(
      await memberModal.locator('[data-guild-join] input[name="invite"]').inputValue(),
      inviteMatch[1],
    );
    await memberModal.locator('[data-guild-join] button[type="submit"]').click();
    await memberModal.waitFor({ state: 'hidden', timeout: 15000 });
    await waitGuildName(memberPage, renamedServer);
    assert.ok(
      await memberPage.locator('[data-channel-list] .channel-row').filter({ hasText: channelName }).count(),
      'member sees the new server channel',
    );
    note('signed-out invite link opened login, returned to the join dialog, and joined');

    await selectTextChannel(memberPage, channelName);
    assert.ok(
      (await ownerPage.locator('.channel-row.active').getAttribute('data-channel-id')) === channelId,
      'owner still has the channel selected',
    );
    await ownerPage.locator('[data-composer-input]').waitFor({ state: 'visible' });

    // Seed enough history that the oldest message needs an older page fetch.
    // Direct inserts avoid the per-user message rate limit and are enough for
    // the search-and-jump page backfill check.
    const oldMarker = `oldest-page-${suffix}-marker`;
    const seedDb = new pg.Client({ connectionString: database.testUrl });
    await seedDb.connect();
    try {
      const ownerRow = await seedDb.query('SELECT id FROM users WHERE username = $1', [
        ownerUser.username,
      ]);
      const ownerId = ownerRow.rows[0]?.id;
      assert.ok(ownerId, 'owner user id for history seed');
      const baseTime = Date.now() - 120000;
      for (let index = 0; index < 66; index += 1) {
        const content = index === 0 ? oldMarker : `history-${index}-${suffix}`;
        await seedDb.query(
          'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
          [randomUUID(), channelId, ownerId, content, baseTime + index * 10],
        );
      }
    } finally {
      await seedDb.end().catch(() => undefined);
    }
    note('seeded more than one page of channel history');

    await ownerPage.reload();
    await ownerPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await waitChannelName(ownerPage, channelName);
    assert.ok(
      !(await ownerPage.locator('.message').filter({ hasText: oldMarker }).count()),
      'oldest message is not in the first page',
    );

    const marker = `first-message-${suffix}`;
    const replyText = `inline-reply-${suffix}`;
    await sendMessage(ownerPage, marker);
    const firstMessage = await waitMessage(ownerPage, marker);
    await waitMessage(memberPage, marker);
    note('owner sent a message and member received it live');

    // Reactions: add, remove, add again.
    await firstMessage.hover();
    await firstMessage.locator('[data-reaction-picker]').click();
    await firstMessage.locator('.reaction-picker [data-reaction-emoji]').first().click();
    const reactionChip = firstMessage.locator('.reaction');
    await reactionChip.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await reactionChip.textContent(), /1/);
    await waitingForText(memberPage, marker, '.reaction', '1');
    await reactionChip.click();
    assert.ok(
      await until(async () => (await firstMessage.locator('.reaction').count()) === 0),
      'reaction removed',
    );
    await firstMessage.hover();
    await firstMessage.locator('[data-reaction-picker]').click();
    await firstMessage.locator('.reaction-picker [data-reaction-emoji]').first().click();
    await firstMessage.locator('.reaction').waitFor({ state: 'visible', timeout: 10000 });
    await waitingForText(memberPage, marker, '.reaction', '1');
    note('reaction toggled on, off, and on again for both users');

    // Inline reply.
    await firstMessage.hover();
    await firstMessage.locator('[data-reply-message]').click();
    await ownerPage.locator('[data-reply-preview]').waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await ownerPage.locator('[data-reply-preview]').textContent(), /Replying to/);
    await sendMessage(ownerPage, replyText);
    const replyMessage = await waitMessage(ownerPage, replyText);
    await replyMessage.locator('.reply-ref').waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await replyMessage.locator('.reply-ref').textContent(), new RegExp(marker));
    await waitMessage(memberPage, replyText);
    note('inline reply sent and shown with its reply reference');

    // Thread with a live reply from the second user and an owner draft.
    await firstMessage.locator('[data-open-thread]').click();
    const ownerPanel = ownerPage.locator('[data-side-panel]');
    await ownerPanel.waitFor({ state: 'visible', timeout: 10000 });
    const draft = `owner-draft-${suffix}`;
    await ownerPanel.locator('[data-thread-input]').fill(draft);

    const memberFirst = await waitMessage(memberPage, marker);
    await memberFirst.locator('[data-open-thread]').click();
    const memberPanel = memberPage.locator('[data-side-panel]');
    await memberPanel.waitFor({ state: 'visible', timeout: 10000 });
    const memberThreadText = `member-thread-reply-${suffix}`;
    await memberPanel.locator('[data-thread-input]').fill(memberThreadText);
    await memberPanel.locator('[data-thread-form] button[type="submit"]').click();
    await memberPanel.locator('.message').filter({ hasText: memberThreadText }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await ownerPanel.locator('.message').filter({ hasText: memberThreadText }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    assert.equal(
      await ownerPanel.locator('[data-thread-input]').inputValue(),
      draft,
      'thread draft survives a live reply',
    );
    await ownerPanel.locator('[data-thread-input]').fill('');
    const ownerThreadText = `owner-thread-reply-${suffix}`;
    await ownerPanel.locator('[data-thread-input]').fill(ownerThreadText);
    await ownerPanel.locator('[data-thread-form] button[type="submit"]').click();
    await ownerPanel.locator('.message').filter({ hasText: ownerThreadText }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await memberPanel.locator('.message').filter({ hasText: ownerThreadText }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await memberPage.keyboard.press('Escape');
    await memberPanel.waitFor({ state: 'hidden', timeout: 10000 });
    await ownerPage.keyboard.press('Escape');
    await ownerPanel.waitFor({ state: 'hidden', timeout: 10000 });
    note('thread replies work for both users and an owner draft is preserved');

    // Pin and unpin through the pins panel.
    await firstMessage.hover();
    await firstMessage.locator('[data-toggle-pin]').click();
    await until(async () => /\bpinned\b/.test(await firstMessage.getAttribute('class')));
    await ownerPage.locator('[data-open-panel="pins"]').click();
    await ownerPanel.waitFor({ state: 'visible', timeout: 10000 });
    await ownerPanel.locator('.panel-item').filter({ hasText: marker }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await ownerPanel.locator('[data-unpin-pin]').first().click();
    await ownerPanel.locator('.panel-empty').filter({ hasText: 'No pinned messages' }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    assert.ok(
      await until(async () => !/\bpinned\b/.test(await firstMessage.getAttribute('class'))),
      'message is no longer pinned',
    );
    await ownerPanel.locator('[data-close-panel]').click();
    note('pin and unpin work through the pins panel');

    // Save and remove through the saved panel.
    await firstMessage.hover();
    await firstMessage.locator('[data-toggle-save]').click();
    await ownerPage.locator('[data-open-panel="saved"]').click();
    await ownerPanel.waitFor({ state: 'visible', timeout: 10000 });
    await ownerPanel.locator('.panel-item').filter({ hasText: marker }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await ownerPanel.locator('[data-unsave-message]').first().click();
    await ownerPanel.locator('.panel-empty').filter({ hasText: 'No saved messages' }).waitFor({
      state: 'visible',
      timeout: 10000,
    });
    await ownerPanel.locator('[data-close-panel]').click();
    note('save and remove work through the saved panel');

    // Search and jump back to the oldest message across an older-history page.
    await ownerPage.locator('[data-open-panel="search"]').click();
    await ownerPanel.waitFor({ state: 'visible', timeout: 10000 });
    await ownerPanel.locator('[data-panel-search-input]').fill(oldMarker);
    await ownerPanel.locator('[data-panel-search-form] button[type="submit"]').click();
    await ownerPanel.locator('.panel-item').filter({ hasText: oldMarker }).waitFor({
      state: 'visible',
      timeout: 15000,
    });
    await ownerPanel.locator('.panel-item').filter({ hasText: oldMarker }).locator('[data-jump-message-id]').click();
    await ownerPage.locator('.message').filter({ hasText: oldMarker }).waitFor({
      state: 'visible',
      timeout: 15000,
    });
    await ownerPanel.waitFor({ state: 'hidden', timeout: 10000 });
    note('search and jump loaded the oldest message from older history');

    // Poll creation, live counts, private votes, removal, and a second vote.
    await ownerPage.locator('[data-composer-input]').scrollIntoViewIfNeeded();
    await ownerPage.locator('[data-poll-toggle]').click();
    const pollQuestion = `Poll question ${suffix}?`;
    await ownerPage.locator('[data-poll-question]').fill(pollQuestion);
    await ownerPage.locator('[data-poll-option="0"]').fill('Yes');
    await ownerPage.locator('[data-poll-option="1"]').fill('No');
    await ownerPage.locator('[data-poll-form] button[type="submit"]').click();
    const ownerPoll = ownerPage.locator('.poll-card').filter({ hasText: pollQuestion }).first();
    const memberPoll = memberPage.locator('.poll-card').filter({ hasText: pollQuestion }).first();
    await ownerPoll.waitFor({ state: 'visible', timeout: 15000 });
    await memberPoll.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await ownerPoll.locator('.poll-foot').textContent(), /^0 votes/);
    assert.match(await memberPoll.locator('.poll-foot').textContent(), /^0 votes/);
    note('poll created through the web UI and broadcast to the second user');

    await memberPoll.locator('.poll-option').nth(0).click();
    await until(
      async () => /^1 vote(?!s)/.test(await memberPoll.locator('.poll-foot').textContent()),
      10000,
    );
    assert.match(await memberPoll.locator('.poll-option').nth(0).getAttribute('class'), /mine/);
    await until(
      async () => /^1 vote(?!s)/.test(await ownerPoll.locator('.poll-foot').textContent()),
      10000,
    );
    assert.ok(
      (await ownerPoll.locator('.poll-option.mine').count()) === 0,
      'owner does not see the member private vote',
    );
    note('member vote updates the public count without leaking private vote state');

    await ownerPoll.locator('.poll-option').nth(1).click();
    await until(
      async () => /^2 votes/.test(await ownerPoll.locator('.poll-foot').textContent()),
      10000,
    );
    assert.match(await ownerPoll.locator('.poll-option').nth(1).getAttribute('class'), /mine/);
    await until(
      async () => /^2 votes/.test(await memberPoll.locator('.poll-foot').textContent()),
      10000,
    );
    assert.match(await memberPoll.locator('.poll-option').nth(0).getAttribute('class'), /mine/);
    note('owner vote updates counts live and keeps each user private vote');

    await memberPoll.locator('.poll-option').nth(0).click();
    await until(async () => (await memberPoll.locator('.poll-option.mine').count()) === 0, 10000);
    assert.match(await memberPoll.locator('.poll-foot').textContent(), /^1 vote(?!s)/);
    assert.ok(
      (await memberPoll.locator('.poll-option.mine').count()) === 0,
      'member removed their own vote',
    );
    await until(
      async () => /^1 vote(?!s)/.test(await ownerPoll.locator('.poll-foot').textContent()),
      10000,
    );
    assert.match(await ownerPoll.locator('.poll-option').nth(1).getAttribute('class'), /mine/);
    note('second click removes a vote and leaves the other user vote in place');

    // Forward a message through the channel picker and check the source label.
    await firstMessage.hover();
    await firstMessage.locator('[data-forward-message]').click();
    const forwardModal = ownerPage.locator('[data-forward-modal]');
    await forwardModal.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(
      (await forwardModal.locator('[data-forward-channel]').count()) >= 2,
      'forward picker lists text channels',
    );
    await forwardModal.locator('[data-forward-search]').fill(forwardChannelName);
    assert.ok(
      await until(async () => (await forwardModal.locator('[data-forward-channel]').count()) === 1),
      'forward search filters to the target channel',
    );
    const forwardDestination = forwardModal.locator('[data-forward-channel]').first();
    assert.match(await forwardDestination.textContent(), new RegExp(forwardChannelName));
    assert.match(await forwardDestination.textContent(), new RegExp(renamedServer));
    await forwardDestination.click();
    await forwardModal.waitFor({ state: 'hidden', timeout: 15000 });
    await ownerPage
      .locator('[data-toast-stack] .toast')
      .filter({ hasText: 'Forwarded to #' + forwardChannelName + '.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await sleep(300);
    assert.equal(
      await ownerPage.locator('[data-toast-stack] .toast').filter({ hasText: 'Owner Check:' }).count(),
      0,
      'own forwarded copy does not add a message notice',
    );
    await selectTextChannel(ownerPage, forwardChannelName);
    const forwardChannelId = await ownerPage
      .locator('.channel-row.active')
      .getAttribute('data-channel-id');
    assert.ok(forwardChannelId, 'forward target channel id');
    const forwardedMessage = await waitMessage(ownerPage, marker);
    const forwardedRef = forwardedMessage.locator('.forwarded-ref');
    await forwardedRef.waitFor({ state: 'visible', timeout: 10000 });
    const forwardedLabel = await forwardedRef.textContent();
    assert.match(forwardedLabel, new RegExp('Forwarded from #' + channelName));
    assert.match(forwardedLabel, new RegExp('in ' + renamedServer));
    note('owner forwarded a message to another channel and saw its source label');

    await selectTextChannel(memberPage, forwardChannelName);
    const memberForwarded = await waitMessage(memberPage, marker);
    const memberForwardedRef = memberForwarded.locator('.forwarded-ref');
    await memberForwardedRef.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await memberForwardedRef.textContent(), new RegExp('Forwarded from #' + channelName));
    note('member sees the forwarded copy with its source label');

    const deniedStatus = await ownerPage.evaluate(async (channelId) => {
      const response = await fetch('/api/channels/' + encodeURIComponent(channelId) + '/permissions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ roleId: 'member', allow: [], deny: ['sendMessages'] }),
      });
      return response.status;
    }, forwardChannelId);
    assert.equal(deniedStatus, 200, 'deny member send permission in the forward target');
    await selectTextChannel(memberPage, channelName);
    const memberSourceMessage = await waitMessage(memberPage, marker);
    await memberSourceMessage.hover();
    await memberSourceMessage.locator('[data-forward-message]').click();
    const blockedModal = memberPage.locator('[data-forward-modal]');
    await blockedModal.waitFor({ state: 'visible', timeout: 10000 });
    await blockedModal.locator('[data-forward-search]').fill(forwardChannelName);
    assert.ok(
      await until(async () => (await blockedModal.locator('[data-forward-channel]').count()) === 1),
      'blocked forward search filters to the target channel',
    );
    member.expectConsoleError(/status of 403/);
    await blockedModal.locator('[data-forward-channel]').first().click();
    const blockedAlert = blockedModal.locator('[data-forward-alert]');
    await blockedAlert.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await blockedAlert.textContent(), /cannot post/i);
    await memberPage.keyboard.press('Escape');
    await blockedModal.waitFor({ state: 'hidden', timeout: 10000 });
    note('a member without send permission sees the forward error alert');

    // Notification inbox: mentions, replies, friend requests and unread channels.
    const mentionText = `@${memberUser.username} inbox-mention-${suffix}`;
    const memberReplyText = `member-reply-${suffix}`;
    await selectTextChannel(ownerPage, forwardChannelName);
    await sendMessage(ownerPage, mentionText);
    await waitMessage(ownerPage, mentionText);
    const memberMarker = await waitMessage(memberPage, marker);
    await memberMarker.hover();
    await memberMarker.locator('[data-reply-message]').click();
    await memberPage.locator('[data-reply-preview]').waitFor({ state: 'visible', timeout: 10000 });
    await sendMessage(memberPage, memberReplyText);
    await waitMessage(memberPage, memberReplyText);
    const friendRequestStatus = await memberPage.evaluate(async (username) => {
      const response = await fetch('/api/friends/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ username }),
      });
      return response.status;
    }, ownerUser.username);
    assert.ok(
      friendRequestStatus === 200 || friendRequestStatus === 201,
      `friend request status: ${friendRequestStatus}`,
    );

    await memberPage.locator('[data-open-inbox]').click();
    const memberInbox = memberPage.locator('[data-inbox-modal]');
    await memberInbox.waitFor({ state: 'visible', timeout: 10000 });
    const memberMentionRow = memberInbox.locator('.inbox-item').filter({ hasText: mentionText });
    await memberMentionRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await memberMentionRow.textContent(), new RegExp(forwardChannelName));
    assert.match(await memberMentionRow.textContent(), new RegExp(renamedServer));
    assert.match(await memberMentionRow.textContent(), /Owner Check/);
    assert.ok(
      await until(async () => await memberInbox.locator('[data-inbox-count="mentions"]').isHidden()),
      'opening the inbox clears the mention count',
    );
    const mentionUnread = await memberPage.evaluate(async () => {
      const response = await fetch('/api/mentions', { credentials: 'same-origin' });
      return (await response.json()).unread;
    });
    assert.equal(mentionUnread, 0, 'opening the inbox marks mentions read on the server');
    await memberMentionRow.click();
    await memberInbox.waitFor({ state: 'hidden', timeout: 10000 });
    await waitChannelName(memberPage, forwardChannelName);
    await selectTextChannel(memberPage, channelName);
    note('member inbox shows the mention and opens its channel');

    const ownerBadge = ownerPage.locator('[data-inbox-badge]');
    const unreadChannelCount = await ownerPage.locator('[data-channel-list] .channel-row.unread').count();
    assert.ok(unreadChannelCount >= 1, 'source channel shows unread before opening the inbox');
    assert.ok(
      await until(
        async () =>
          (await ownerBadge.isVisible()) &&
          (await ownerBadge.textContent()).trim() === String(unreadChannelCount),
      ),
      'inbox badge counts the unread channels',
    );
    const declinedUser = await registerUser(base, `req_${suffix}`, 'Request Check');
    const declineApi = await request.newContext({ baseURL: base, storageState: declinedUser.state });
    try {
      const declineResponse = await declineApi.post('/api/friends/request', {
        data: { username: ownerUser.username },
      });
      assert.ok(declineResponse.ok(), `declined friend request status: ${declineResponse.status()}`);
    } finally {
      await declineApi.dispose().catch(() => undefined);
    }
    await ownerPage.locator('[data-open-inbox]').click();
    const ownerInbox = ownerPage.locator('[data-inbox-modal]');
    await ownerInbox.waitFor({ state: 'visible', timeout: 10000 });
    await ownerInbox
      .locator('.inbox-empty')
      .filter({ hasText: 'No mentions yet' })
      .waitFor({ state: 'visible', timeout: 10000 });

    await ownerInbox.locator('[data-inbox-tab="replies"]').click();
    const replyRow = ownerInbox.locator('.inbox-item').filter({ hasText: memberReplyText });
    await replyRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await replyRow.textContent(), /Member Check/);
    assert.match(await replyRow.textContent(), new RegExp(channelName));
    assert.match(await replyRow.locator('.inbox-item-extra').textContent(), /Replying to:/);
    assert.match(await replyRow.locator('.inbox-item-extra').textContent(), new RegExp(marker));
    assert.ok(
      await until(async () => await ownerInbox.locator('[data-inbox-count="replies"]').isHidden()),
      'opening replies clears its count',
    );
    const replyUnread = await ownerPage.evaluate(async () => {
      const response = await fetch('/api/replies', { credentials: 'same-origin' });
      return (await response.json()).unread;
    });
    assert.equal(replyUnread, 0, 'opening replies marks them read on the server');

    await ownerInbox.locator('[data-inbox-tab="requests"]').click();
    const requestRow = ownerInbox.locator('.inbox-request').filter({ hasText: 'Member Check' });
    await requestRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await requestRow.textContent(), new RegExp('@' + memberUser.username));
    const declineRow = ownerInbox.locator('.inbox-request').filter({ hasText: 'Request Check' });
    await declineRow.waitFor({ state: 'visible', timeout: 10000 });
    await declineRow.locator('[data-inbox-request-decline]').click();
    await declineRow.waitFor({ state: 'hidden', timeout: 10000 });
    await ownerPage
      .locator('[data-toast-stack] .toast')
      .filter({ hasText: 'Friend request declined.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await requestRow.locator('[data-inbox-request-accept]').click();
    await ownerInbox
      .locator('.inbox-empty')
      .filter({ hasText: 'No friend requests' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await ownerPage
      .locator('[data-toast-stack] .toast')
      .filter({ hasText: 'You and Member Check are friends.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const friendState = await ownerPage.evaluate(async () => {
      const response = await fetch('/api/friends', { credentials: 'same-origin' });
      const data = await response.json();
      return {
        friends: (data.friends || []).map((person) => person.username),
        incoming: (data.incoming || []).map((item) => item.user && item.user.username),
      };
    });
    assert.ok(friendState.friends.includes(memberUser.username), 'accepted friend is stored');
    assert.ok(
      !friendState.incoming.includes(declinedUser.username),
      'declined friend request is removed on the server',
    );
    note('owner inbox shows replies, declines a request and accepts another');

    await ownerInbox.locator('[data-inbox-tab="unread"]').click();
    const unreadRow = ownerInbox.locator('.inbox-item').filter({ hasText: '#' + channelName });
    await unreadRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await unreadRow.textContent(), new RegExp(renamedServer));
    assert.match(
      await ownerInbox.locator('.inbox-unread-head').textContent(),
      new RegExp('^' + unreadChannelCount + ' with something new'),
    );
    await ownerInbox.locator('[data-inbox-mark-all]').click();
    await ownerInbox
      .locator('.inbox-empty')
      .filter({ hasText: 'No unread messages' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(await until(async () => await ownerBadge.isHidden()), 'inbox badge clears after mark all read');
    const unreadClass = await ownerPage
      .locator('[data-channel-list] .channel-row')
      .filter({ hasText: channelName })
      .first()
      .getAttribute('class');
    assert.ok(!/\bunread\b/.test(unreadClass || ''), 'channel row no longer shows unread after mark all read');
    note('owner inbox unread tab lists the channel and marks all read');

    const liveUnreadText = `live-unread-${suffix}`;
    await sendMessage(memberPage, liveUnreadText);
    await waitMessage(memberPage, liveUnreadText);
    const liveUnreadRow = ownerInbox.locator('.inbox-item').filter({ hasText: '#' + channelName });
    await liveUnreadRow.waitFor({ state: 'visible', timeout: 10000 });
    note('open inbox shows a new unread channel live');

    const dmMessageText = `dm-inbox-${suffix}`;
    const dmResult = await memberPage.evaluate(async ({ ownerUsername, text }) => {
      const headers = { 'Content-Type': 'application/json' };
      const friendsRes = await fetch('/api/friends', { credentials: 'same-origin' });
      const friends = await friendsRes.json();
      const owner = (friends.friends || []).find((person) => person.username === ownerUsername);
      if (!owner) return { error: 'owner not in member friends' };
      const openRes = await fetch('/api/dms', {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ userId: owner.id }),
      });
      const opened = await openRes.json();
      const dmId = opened.dm && opened.dm.id;
      if (!dmId) return { error: 'dm open', status: openRes.status, body: opened };
      const sendRes = await fetch('/api/dms/' + encodeURIComponent(dmId) + '/messages', {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ content: text, mediaIds: [] }),
      });
      return { dmId, openStatus: openRes.status, sendStatus: sendRes.status };
    }, { ownerUsername: ownerUser.username, text: dmMessageText });
    assert.ok(dmResult.dmId, `dm setup failed: ${JSON.stringify(dmResult)}`);
    assert.ok(
      dmResult.openStatus === 200 || dmResult.openStatus === 201,
      `dm open status: ${dmResult.openStatus}`,
    );
    assert.ok(
      dmResult.sendStatus === 200 || dmResult.sendStatus === 201,
      `dm send status: ${dmResult.sendStatus}`,
    );
    const dmInboxRow = ownerInbox.locator('[data-inbox-open-dm]').first();
    await dmInboxRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await dmInboxRow.textContent(), /Member Check/);
    assert.match(await dmInboxRow.textContent(), /Direct message/);
    await dmInboxRow.click();
    await ownerInbox.waitFor({ state: 'hidden', timeout: 10000 });
    await ownerPage.waitForFunction(
      () => {
        const node = document.querySelector('[data-chat-header] .chat-title h2');
        return Boolean(node && node.textContent.trim() === 'Member Check');
      },
      { timeout: 15000 },
    );
    note('unread inbox row opens the direct message');

    // Direct message switching: a second conversation is warmed or cached, so
    // clicks paint the thread at once and never flash an empty placeholder.
    const firstDmId = dmResult.dmId;
    const secondDmText = `second-dm-${suffix}`;
    const dmExtra = await registerUser(base, `dmx_${suffix}`, 'DM Extra');
    const extraApi = await request.newContext({ baseURL: base, storageState: dmExtra.state });
    const ownerDmApi = await request.newContext({ baseURL: base, storageState: ownerUser.state });
    let secondDmId = null;
    try {
      const [extraMeRes, ownerMeRes] = await Promise.all([extraApi.get('/api/me'), ownerDmApi.get('/api/me')]);
      const extraMe = await extraMeRes.json();
      const ownerMe = await ownerMeRes.json();
      const requestRes = await ownerDmApi.post('/api/friends/request', {
        data: { username: dmExtra.username },
      });
      assert.ok(requestRes.ok(), `second DM friend request: ${requestRes.status()}`);
      const acceptRes = await extraApi.post('/api/friends/accept', {
        data: { userId: ownerMe.user.id },
      });
      assert.ok(acceptRes.ok(), `second DM friend accept: ${acceptRes.status()}`);
      const openRes = await ownerDmApi.post('/api/dms', { data: { userId: extraMe.user.id } });
      const opened = await openRes.json();
      secondDmId = opened.dm && opened.dm.id;
      assert.ok(secondDmId, `second DM open: ${JSON.stringify(opened)}`);
      const sent = await extraApi.post(`/api/dms/${secondDmId}/messages`, {
        data: { content: secondDmText, mediaIds: [] },
      });
      assert.ok([200, 201].includes(sent.status()), `second DM message: ${sent.status()}`);
    } finally {
      await extraApi.dispose().catch(() => undefined);
      await ownerDmApi.dispose().catch(() => undefined);
    }
    await ownerPage.reload({ waitUntil: 'domcontentloaded' });
    await ownerPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await ownerPage.locator('[data-connection].online').waitFor({ state: 'visible', timeout: 30000 });
    await ownerPage.locator('[data-view-dms]').first().click();
    await ownerPage.locator(`[data-dm-id="${firstDmId}"]`).first().waitFor({ state: 'visible', timeout: 15000 });
    await ownerPage.locator(`[data-dm-id="${secondDmId}"]`).first().waitFor({ state: 'visible', timeout: 15000 });
    await waitMessage(ownerPage, dmMessageText);
    const switchSecondStart = Date.now();
    await ownerPage.locator(`[data-dm-id="${secondDmId}"]`).first().click();
    await waitMessage(ownerPage, secondDmText, 5000);
    const switchSecondMs = Date.now() - switchSecondStart;
    assert.ok(switchSecondMs < 1500, `switching to a warmed DM took ${switchSecondMs} ms`);
    const cachedSwitch = await ownerPage.evaluate(
      ({ firstId, secondId, firstText, secondText }) => {
        const scroll = () => document.getElementById('message-scroll')?.textContent || '';
        const check = (id, text) => {
          const row = document.querySelector(`[data-dm-id="${id}"]`);
          if (!row) return { ok: false, reason: 'missing row' };
          row.click();
          const words = scroll();
          return {
            ok: words.includes(text) && !words.includes('No messages here yet') && !words.includes('Loading messages'),
            words: words.slice(0, 120),
          };
        };
        return { first: check(firstId, firstText), second: check(secondId, secondText) };
      },
      { firstId: firstDmId, secondId: secondDmId, firstText: dmMessageText, secondText: secondDmText },
    );
    assert.ok(cachedSwitch.first.ok, `cached first DM paints at once: ${JSON.stringify(cachedSwitch.first)}`);
    assert.ok(cachedSwitch.second.ok, `cached second DM paints at once: ${JSON.stringify(cachedSwitch.second)}`);
    note('switching between direct messages shows cached content without a loading flash');

    await ownerPage.locator('[data-open-inbox]').click();
    await ownerInbox.waitFor({ state: 'visible', timeout: 10000 });
    await ownerPage.keyboard.press('Escape');
    await ownerInbox.waitFor({ state: 'hidden', timeout: 10000 });
    assert.ok(
      await ownerPage.evaluate(
        () => document.activeElement === document.querySelector('[data-open-inbox]'),
      ),
      'Escape returns focus to the inbox bell',
    );
    note('inbox closes with Escape and returns focus to the bell');

    await ownerPage.locator('[data-open-inbox]').click();
    await ownerInbox.waitFor({ state: 'visible', timeout: 10000 });
    await ownerInbox.locator('[data-inbox-tab="replies"]').click();
    const replyRowAgain = ownerInbox.locator('.inbox-item').filter({ hasText: memberReplyText });
    await replyRowAgain.waitFor({ state: 'visible', timeout: 10000 });
    await replyRowAgain.click();
    await ownerInbox.waitFor({ state: 'hidden', timeout: 10000 });
    await waitChannelName(ownerPage, channelName);
    note('owner inbox reply row opens the replied channel');

    const previewUrl = `https://preview.example/cove-${suffix}`;
    const emptyPreviewUrl = `https://preview.example/empty-${suffix}`;
    const gifPreviewUrl = 'https://media.giphy.com/media/covecheck/giphy.gif';
    const previewRequests = [];
    const previewPayload = JSON.stringify({
      preview: {
        title: 'Cove preview title',
        description: 'A short preview description.',
        siteName: 'Preview Site',
        imageUrl: 'https://cdn.preview.example/pic.png',
      },
    });
    const onePixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64',
    );
    for (const page of [ownerPage, memberPage]) {
      await page.route(/\/api\/link-preview\?/, (route) => {
        const requested = new URL(route.request().url()).searchParams.get('url') || '';
        previewRequests.push(requested);
        const body = requested === emptyPreviewUrl ? JSON.stringify({ preview: null }) : previewPayload;
        return route.fulfill({ status: 200, contentType: 'application/json', body });
      });
      await page.route(/\/api\/link-preview\/image\?/, (route) =>
        route.fulfill({ status: 200, contentType: 'image/png', body: onePixel }),
      );
    }
    await sendMessage(ownerPage, `${previewUrl} check this link`);
    await waitMessage(ownerPage, previewUrl);
    await waitMessage(memberPage, previewUrl);
    for (const page of [ownerPage, memberPage]) {
      const card = page.locator('.message .link-preview').filter({ hasText: 'Cove preview title' });
      await card.waitFor({ state: 'visible', timeout: 10000 });
      assert.match(await card.textContent(), /Preview Site/);
      assert.match(await card.textContent(), /A short preview description\./);
      assert.match(
        (await card.locator('img.link-preview-image').getAttribute('src')) || '',
        /^\/api\/link-preview\/image\?url=/,
        'preview image uses the server image proxy',
      );
    }
    note('link previews render from the API for both users');

    await sendMessage(ownerPage, `${emptyPreviewUrl} has no preview`);
    const emptyPreviewMessage = await waitMessage(ownerPage, emptyPreviewUrl);
    await waitMessage(memberPage, emptyPreviewUrl);
    await until(async () => previewRequests.includes(emptyPreviewUrl));
    assert.equal(
      await emptyPreviewMessage.locator('.link-preview').count(),
      0,
      'a null preview result shows no card',
    );
    await sendMessage(ownerPage, gifPreviewUrl);
    const gifMessage = await waitMessage(ownerPage, 'giphy.gif');
    await waitMessage(memberPage, 'giphy.gif');
    await sleep(250);
    assert.equal(
      await gifMessage.locator('.link-preview-mount').count(),
      0,
      'a Giphy GIF-only message skips link previews',
    );
    assert.ok(
      !previewRequests.includes(gifPreviewUrl),
      'no preview request is made for a Giphy GIF-only message',
    );
    note('link previews ignore null results and Giphy GIF-only messages');

    // Server settings: overview, roles, member roles, bans, audit and focus.
    const settingsGuildId = await ownerPage
      .locator('[data-guild-rail] .guild-pill.active')
      .getAttribute('data-guild-id');
    assert.ok(settingsGuildId, 'owner active guild id');
    const settingsInviteCode = inviteLink.match(/\/invite\/([0-9a-f]{16})$/)?.[1];
    assert.ok(settingsInviteCode, 'settings test invite code');
    const joinDeclined = async () => {
      const joinApi = await request.newContext({
        baseURL: base,
        storageState: declinedUser.state,
      });
      try {
        const joinResponse = await joinApi.post(`/api/invites/${settingsInviteCode}`, { data: {} });
        assert.ok(
          joinResponse.ok(),
          `Request Check join status: ${joinResponse.status()} ${await joinResponse.text()}`,
        );
      } finally {
        await joinApi.dispose().catch(() => undefined);
      }
    };
    const readGuildSnapshot = (guildId) =>
      ownerPage.evaluate(async (wantedGuild) => {
        const response = await fetch('/api/bootstrap', { credentials: 'same-origin' });
        const data = await response.json();
        const guild = (data.guilds || []).find((entry) => entry.id === wantedGuild);
        return {
          iconColor: guild ? guild.iconColor : null,
          iconUrl: guild ? guild.iconUrl : null,
          bannerUrl: guild ? guild.bannerUrl : null,
          welcomeMessage: guild ? guild.welcomeMessage : null,
          members: guild
            ? (guild.members || []).map((member) => ({
                id: member.id,
                username: member.username,
                role: member.role,
                roleIds: member.roleIds || [],
                permissions: member.permissions || [],
              }))
            : [],
        };
      }, guildId);
    const initialGuild = await readGuildSnapshot(settingsGuildId);
    const memberCheckId = initialGuild.members.find(
      (member) => member.username === memberUser.username,
    )?.id;
    assert.ok(memberCheckId, 'member account is in the server snapshot');

    const settingsButton = ownerPage.locator('.guild-header [data-open-server-settings]');
    await settingsButton.waitFor({ state: 'visible', timeout: 10000 });
    await settingsButton.click();
    const settingsModal = ownerPage.locator('[data-server-settings-modal]');
    await settingsModal.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await settingsModal.locator('[data-server-settings-title]').textContent(), renamedServer);
    // Opening the overview starts a retention request. Wait for its controls
    // before editing the form, and reuse the locator below.
    const retention30 = settingsModal.locator('[data-server-retention="30"]');
    await retention30.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(
      await until(async () => retention30.isEnabled()),
      true,
      'retention controls finish loading before overview edits',
    );
    const welcomeMessage = `Welcome to ${renamedServer} ${suffix}`;
    await settingsModal.locator('[data-server-overview-color]').fill('not-a-color');
    await settingsModal
      .locator('[data-server-overview-form] button[type="submit"]')
      .click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Use a hex color like #5865f2.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(
      (await readGuildSnapshot(settingsGuildId)).iconColor === '#123abc',
      false,
      'invalid color was not saved',
    );
    await settingsModal.locator('[data-server-overview-color]').fill('#123abc');
    await settingsModal.locator('[data-server-overview-welcome]').fill(welcomeMessage);
    await settingsModal
      .locator('[data-server-overview-form] button[type="submit"]')
      .click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Server settings saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const overviewGuild = await readGuildSnapshot(settingsGuildId);
    assert.equal(overviewGuild.iconColor, '#123abc', 'saved server icon color');
    assert.equal(overviewGuild.welcomeMessage, welcomeMessage, 'saved welcome message');
    assert.equal(await settingsModal.locator('[data-server-picture-upload="icon"]').isEnabled(), true, 'icon upload remains enabled after saving overview');
    assert.equal(await settingsModal.locator('[data-server-picture-upload="server-banner"]').isEnabled(), true, 'banner upload remains enabled after saving overview');
    note('owner saves server overview settings');

    const readRetention = () =>
      ownerPage.evaluate(async (id) => {
        const response = await fetch(`/api/guilds/${id}/retention`, { credentials: 'same-origin' });
        return (await response.json()).retentionDays;
      }, settingsGuildId);
    const retentionDraftName = `${renamedServer} keep`;
    await settingsModal.locator('[data-server-overview-name]').fill(retentionDraftName);
    await retention30.click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Old messages go after 30 days.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await readRetention(), 30, 'retention is saved');
    assert.equal(
      await settingsModal.locator('[data-server-retention="30"]').getAttribute('aria-pressed'),
      'true',
      '30 day retention is selected',
    );
    assert.equal(
      await settingsModal.locator('[data-server-overview-name]').inputValue(),
      retentionDraftName,
      'retention save preserves overview draft',
    );
    await settingsModal.locator('[data-server-retention="0"]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Messages are kept for ever.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await readRetention(), 0, 'retention is cleared');
    assert.equal(
      await settingsModal.locator('[data-server-retention="0"]').getAttribute('aria-pressed'),
      'true',
      'keep for ever is selected',
    );
    assert.equal(
      await settingsModal.locator('[data-server-overview-name]').inputValue(),
      retentionDraftName,
      'retention clear preserves overview draft',
    );
    await ownerPage.route('**/api/guilds/*/retention', async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Only admins can change server settings.' }),
        });
      } else {
        await route.continue();
      }
    });
    owner.expectConsoleError(/status of 403/);
    await settingsModal.locator('[data-server-retention="90"]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Only admins can change server settings.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await readRetention(), 0, 'failed retention save does not change the server');
    assert.equal(
      await settingsModal.locator('[data-server-retention="0"]').getAttribute('aria-pressed'),
      'true',
      'failed retention save keeps the old selection',
    );
    await ownerPage.unroute('**/api/guilds/*/retention');
    await settingsModal.locator('[data-server-overview-name]').fill(renamedServer);
    note('owner sets and clears message retention in server overview');

    const imageData = await ownerPage.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 8;
      canvas.height = 8;
      const context = canvas.getContext('2d');
      context.fillStyle = '#22aa77';
      context.fillRect(0, 0, 8, 8);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const picture = { name: 'server.png', mimeType: 'image/png', buffer: Buffer.from(imageData, 'base64') };
    const pendingName = `${renamedServer} draft`;
    await settingsModal.locator('[data-server-overview-name]').fill(pendingName);
    for (const [kind, property, label] of [
      ['icon', 'iconUrl', 'Server icon'],
      ['server-banner', 'bannerUrl', 'Server banner'],
    ]) {
      await settingsModal.locator(`[data-server-picture-file="${kind}"]`).setInputFiles(picture);
      await settingsModal.locator('[data-server-settings-alert]')
        .filter({ hasText: `${label} updated.` }).waitFor({ state: 'visible', timeout: 15000 });
      const snapshot = await readGuildSnapshot(settingsGuildId);
      assert.match(snapshot[property], /^\/api\/media\//, `${label} is saved`);
      assert.equal(await settingsModal.locator('[data-server-overview-name]').inputValue(), pendingName, 'picture save preserves overview draft');
      if (kind === 'icon') {
        const image = ownerPage.locator(`[data-guild-id="${settingsGuildId}"] img`);
        await until(() => image.evaluate((node) => node.complete && node.naturalWidth > 0));
      }
      await settingsModal.locator(`[data-server-picture-remove="${kind}"]`).click();
      await settingsModal.locator('[data-server-settings-alert]')
        .filter({ hasText: `${label} removed.` }).waitFor({ state: 'visible', timeout: 15000 });
      assert.equal((await readGuildSnapshot(settingsGuildId))[property], null, `${label} is removed`);
      assert.equal(await settingsModal.locator('[data-server-overview-name]').inputValue(), pendingName, 'picture removal preserves overview draft');
    }
    await settingsModal.locator('[data-server-overview-name]').fill(renamedServer);
    note('owner uploads and removes server icon and banner without losing the overview draft');

    await settingsModal.locator('[data-server-settings-tab="roles"]').click();
    const roleCreateForm = settingsModal.locator('[data-role-create-form]');
    await roleCreateForm.waitFor({ state: 'visible', timeout: 10000 });
    await settingsModal.locator('[data-role-new-name]').fill('Helper');
    await settingsModal.locator('[data-role-new-color]').fill('#22c55e');
    await settingsModal.locator('[data-role-new-perm="manageMessages"]').check();
    await roleCreateForm.locator('button[type="submit"]').click();
    const helperCard = settingsModal
      .locator('.server-settings-role')
      .filter({ hasText: 'Helper' });
    await helperCard.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await helperCard.textContent(), /manageMessages/);
    await settingsModal.locator('[data-role-new-name]').fill('Temp');
    await roleCreateForm.locator('button[type="submit"]').click();
    const tempCard = settingsModal.locator('.server-settings-role').filter({ hasText: 'Temp' });
    await tempCard.waitFor({ state: 'visible', timeout: 10000 });
    await tempCard.locator('[data-role-delete]').click();
    await tempCard.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Role deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const roleList = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/roles`, {
        credentials: 'same-origin',
      });
      return ((await response.json()).roles || []).map((role) => ({
        id: role.id,
        name: role.name,
        permissions: role.permissions || [],
      }));
    }, settingsGuildId);
    const helperRole = roleList.find((role) => role.name === 'Helper');
    assert.ok(helperRole, 'Helper role stored on the server');
    assert.deepEqual(helperRole.permissions, ['manageMessages']);
    assert.ok(!roleList.some((role) => role.name === 'Temp'), 'Temp role removed');
    note('owner creates and deletes made roles in server settings');

    await settingsModal.locator('[data-role-new-name]').fill('Sorter');
    await settingsModal.locator('[data-role-new-color]').fill('#f97316');
    await settingsModal.locator('[data-role-new-perm="pinMessages"]').check();
    await roleCreateForm.locator('button[type="submit"]').click();
    const sorterCard = settingsModal.locator('.server-settings-role').filter({ hasText: 'Sorter' });
    await sorterCard.waitFor({ state: 'visible', timeout: 10000 });
    const helperEditCard = settingsModal.locator('.server-settings-role').filter({ hasText: 'Helper' });
    await helperEditCard.locator('[data-role-edit]').click();
    await settingsModal.locator('[data-role-edit-name]').fill('Helper Plus');
    await settingsModal.locator('[data-role-edit-color]').fill('#38bdf8');
    await settingsModal.locator('[data-role-edit-perm="pinMessages"]').check();
    await settingsModal.locator('[data-role-edit-save]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Role saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const editedHelperCard = settingsModal.locator('.server-settings-role').filter({ hasText: 'Helper Plus' });
    await editedHelperCard.waitFor({ state: 'visible', timeout: 10000 });
    await editedHelperCard.locator('[data-role-hoist]').check();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Helper Plus shows on its own.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const orderBefore = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/roles`, {
        credentials: 'same-origin',
      });
      const roles = (await response.json()).roles || [];
      return roles
        .filter((role) => !['owner', 'admin', 'member'].includes(role.id))
        .sort((left, right) => Number(right.position || 0) - Number(left.position || 0))
        .map((role) => role.id);
    }, settingsGuildId);
    const helperInOrder = settingsModal.locator('.server-settings-role').filter({ hasText: 'Helper Plus' });
    if (await helperInOrder.locator('[data-role-move-up]').isEnabled()) {
      await helperInOrder.locator('[data-role-move-up]').click();
    } else {
      await helperInOrder.locator('[data-role-move-down]').click();
    }
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Role order saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const roleDetails = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/roles`, {
        credentials: 'same-origin',
      });
      return (await response.json()).roles || [];
    }, settingsGuildId);
    const savedHelper = roleDetails.find((role) => role.id === helperRole.id);
    assert.ok(savedHelper, 'edited Helper role still exists');
    assert.equal(savedHelper.name, 'Helper Plus', 'role name saved');
    assert.equal(savedHelper.hoist, true, 'show separately saved');
    assert.ok(savedHelper.permissions.includes('pinMessages'), 'role edit added pinMessages');
    assert.ok(savedHelper.permissions.includes('manageMessages'), 'role edit kept manageMessages');
    const orderAfter = roleDetails
      .filter((role) => !['owner', 'admin', 'member'].includes(role.id))
      .sort((left, right) => Number(right.position || 0) - Number(left.position || 0))
      .map((role) => role.id);
    assert.notDeepEqual(orderAfter, orderBefore, 'role reorder changed the saved order');
    const sorterAgain = settingsModal.locator('.server-settings-role').filter({ hasText: 'Sorter' });
    await sorterAgain.locator('[data-role-delete]').click();
    await sorterAgain.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Role deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner edits a role, turns on show separately, reorders roles and deletes one');

    await settingsModal.locator('[data-server-settings-tab="members"]').click();
    const memberSettingsRow = settingsModal
      .locator('.server-settings-member')
      .filter({ hasText: 'Member Check' });
    await memberSettingsRow.waitFor({ state: 'visible', timeout: 10000 });
    await memberSettingsRow
      .locator(`[data-member-role][data-role-id="${helperRole.id}"]`)
      .check();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Member roles saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await memberSettingsRow.textContent(), /Roles: Helper/);
    const afterAssign = await readGuildSnapshot(settingsGuildId);
    const assignedMember = afterAssign.members.find((member) => member.username === memberUser.username);
    assert.ok(assignedMember && assignedMember.roleIds.includes(helperRole.id), 'made role assigned');
    note('owner assigns a made role to a member');

    const memberBaseRole = memberSettingsRow.locator(`[data-member-base-role="${memberCheckId}"]`);
    await memberBaseRole.selectOption('admin');
    await until(async () => {
      const snapshot = await readGuildSnapshot(settingsGuildId);
      return snapshot.members.some((member) => member.id === memberCheckId && member.role === 'admin');
    });
    await until(async () =>
      await settingsModal
        .locator('.server-settings-member')
        .filter({ hasText: 'Member Check' })
        .locator(`[data-member-base-role="${memberCheckId}"]`)
        .inputValue() === 'admin',
    );
    await settingsModal
      .locator('.server-settings-member')
      .filter({ hasText: 'Member Check' })
      .locator(`[data-member-base-role="${memberCheckId}"]`)
      .selectOption('member');
    await until(async () => {
      const snapshot = await readGuildSnapshot(settingsGuildId);
      return snapshot.members.some((member) => member.id === memberCheckId && member.role === 'member');
    });
    note('owner switches a member base role between admin and member');

    const memberRowLive = settingsModal.locator(
      `.server-settings-member[data-settings-member="${memberCheckId}"]`,
    );
    const memberSearch = settingsModal.locator('[data-member-search]');
    await memberSearch.fill('no-such-member-xyz');
    await settingsModal
      .locator('.server-settings-empty')
      .filter({ hasText: 'No members match that search.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberRowLive.isVisible(), false, 'search hides other members');
    await memberSearch.fill('member check');
    await memberRowLive.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(await memberRowLive.isVisible(), 'search shows the matching member');
    await memberSearch.fill('');
    ownerPage.once('dialog', (dialog) => dialog.accept('Nick Check'));
    await memberRowLive.locator('[data-member-nickname]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Nickname saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => /Nick Check/.test(await memberRowLive.textContent()));
    ownerPage.once('dialog', (dialog) => dialog.accept(''));
    await memberRowLive.locator('[data-member-nickname]').click();
    await until(async () => /Member Check/.test(await memberRowLive.textContent()));
    await memberRowLive
      .locator(`[data-member-timeout="${memberCheckId}"]`)
      .selectOption('60');
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Member Check is timed out.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => /timed out/i.test(await memberRowLive.textContent()));
    await memberPage
      .locator('[data-chat-lock-banner]')
      .filter({ hasText: 'You are timed out in this server' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(
      await memberPage.locator('[data-composer-input]').isDisabled(),
      true,
      'composer input is disabled during a timeout',
    );
    await memberRowLive
      .locator(`[data-member-timeout="${memberCheckId}"]`)
      .selectOption('0');
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Member Check can speak again.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => !/timed out/i.test(await memberRowLive.textContent()));
    await memberPage.locator('[data-chat-lock-banner]').waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(
      await memberPage.locator('[data-composer-input]').isDisabled(),
      false,
      'composer input is enabled after the timeout is cleared',
    );
    note('owner searches members, changes a nickname, times out a member and clears it');

    await joinDeclined();
    const requestSettingsRow = settingsModal
      .locator('.server-settings-member')
      .filter({ hasText: 'Request Check' });
    await requestSettingsRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await requestSettingsRow.textContent(), new RegExp('@' + declinedUser.username));
    note('open server settings shows a joining member live');

    const requestedSettingsRow = settingsModal
      .locator('.server-settings-member')
      .filter({ hasText: 'Request Check' });
    ownerPage.once('dialog', (dialog) => dialog.accept('Repeated spam'));
    await requestedSettingsRow.locator('[data-member-ban]').click();
    await requestedSettingsRow.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Member banned.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await settingsModal.locator('[data-server-settings-tab="bans"]').click();
    const banRow = settingsModal.locator('.server-settings-ban').filter({ hasText: 'Request Check' });
    await banRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await banRow.textContent(), new RegExp('@' + declinedUser.username));
    assert.match(await banRow.textContent(), /Reason: Repeated spam/, 'ban reason saved from the prompt');
    await banRow.locator('[data-ban-unban]').click();
    await banRow.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('.server-settings-empty')
      .filter({ hasText: 'No bans yet.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const remainingBans = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/bans`, {
        credentials: 'same-origin',
      });
      return (await response.json()).bans || [];
    }, settingsGuildId);
    assert.equal(remainingBans.length, 0, 'ban removed on the server');
    note('owner bans and unbans a member from server settings');

    await settingsModal.locator('[data-server-settings-tab="members"]').click();
    await joinDeclined();
    const rejoinedRow = settingsModal
      .locator('.server-settings-member')
      .filter({ hasText: 'Request Check' });
    await rejoinedRow.waitFor({ state: 'visible', timeout: 10000 });
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await rejoinedRow.locator('[data-member-kick]').click();
    await rejoinedRow.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Member kicked.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const afterKick = await readGuildSnapshot(settingsGuildId);
    assert.ok(
      !afterKick.members.some((member) => member.username === declinedUser.username),
      'kicked member removed from the server',
    );
    note('owner kicks a rejoined member from server settings');

    await settingsModal.locator('[data-server-settings-tab="audit"]').click();
    await settingsModal
      .locator('[data-audit-action]')
      .first()
      .waitFor({ state: 'visible', timeout: 10000 });
    const auditText = await settingsModal.locator('[data-server-settings-panel="audit"]').textContent();
    assert.match(auditText, /Role created/);
    assert.match(auditText, /Member roles updated/);
    assert.match(auditText, /Member role updated/);
    assert.match(auditText, /Member banned/);
    assert.match(auditText, /Member unbanned/);
    assert.match(auditText, /Member kicked/);
    note('server settings audit log lists recent actions');

    await ownerPage.keyboard.press('Escape');
    await settingsModal.waitFor({ state: 'hidden', timeout: 10000 });
    assert.ok(
      await ownerPage.evaluate(
        () =>
          document.activeElement ===
          document.querySelector('.guild-header [data-open-server-settings]'),
      ),
      'Escape returns focus to the server settings button',
    );
    note('server settings closes with Escape and returns focus');

    // Permission-aware controls: a plain member can invite (the server grants
    // createInvites) but cannot rename or create channels. A member payload
    // without any of those permissions sees none of the three controls.
    const joinedGuildId = await memberPage
      .locator('[data-guild-rail] .guild-pill.active')
      .getAttribute('data-guild-id');
    assert.ok(joinedGuildId, 'joined server guild id');
    await memberPage.locator('.guild-header [data-open-guild-modal]').click();
    const memberCheckModal = memberPage.locator('[data-guild-modal]');
    await memberCheckModal.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(
      await memberCheckModal.locator('[data-guild-rename]').isHidden(),
      'plain member cannot see rename controls',
    );
    assert.ok(
      await memberCheckModal.locator('[data-guild-channel-create]').isHidden(),
      'plain member cannot see channel creation controls',
    );
    assert.ok(
      await memberCheckModal.locator('[data-guild-invite-section]').isVisible(),
      'plain member with createInvites can still create an invite link',
    );
    await memberPage.keyboard.press('Escape');
    await memberCheckModal.waitFor({ state: 'hidden', timeout: 10000 });
    await memberPage.locator('.guild-header [data-open-server-settings]').click();
    const memberSettings = memberPage.locator('[data-server-settings-modal]');
    await memberSettings.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(
      await memberSettings.locator('[data-server-settings-tab="roles"]').isHidden(),
      'plain member cannot see the roles tab',
    );
    assert.ok(
      await memberSettings.locator('[data-server-settings-tab="bans"]').isHidden(),
      'plain member cannot see the bans tab',
    );
    assert.ok(
      await memberSettings.locator('[data-server-settings-tab="audit"]').isHidden(),
      'plain member cannot see the audit tab',
    );
    assert.ok(
      await memberSettings.locator('[data-server-settings-tab="automod"]').isHidden(),
      'plain member cannot see the AutoMod tab',
    );
    assert.equal(
      await memberSettings.locator('[data-server-overview-form]').count(),
      0,
      'plain member sees no server overview form',
    );
    const memberRetention = memberSettings.locator('[data-server-retention="30"]');
    await memberRetention.waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => {
      const card = memberSettings.locator('[data-server-retention-card]');
      return (await card.count()) > 0 && !(await card.textContent()).includes('Loading retention');
    });
    assert.equal(await memberRetention.isDisabled(), true, 'plain member cannot change message retention');
    await memberSettings.locator('[data-server-settings-tab="members"]').click();
    await memberSettings.locator('.server-settings-member').first().waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberSettings.locator('[data-member-ban]').count(), 0);
    assert.equal(await memberSettings.locator('[data-member-kick]').count(), 0);
    assert.equal(await memberSettings.locator('[data-member-role]').count(), 0);
    await memberPage.keyboard.press('Escape');
    await memberSettings.waitFor({ state: 'hidden', timeout: 10000 });
    note('member server settings hides staff tabs and moderation controls');

    // Remaining server settings tabs: emoji, stickers, soundboard, onboarding,
    // welcome, webhooks, events, invites and the danger zone.
    await settingsButton.click();
    await settingsModal.waitFor({ state: 'visible', timeout: 10000 });
    await settingsModal.locator('[data-server-settings-tab="emoji"]').click();
    const emojiPanel = settingsModal.locator('[data-server-settings-panel="emoji"]');
    await emojiPanel.locator('[data-emoji-form]').waitFor({ state: 'visible', timeout: 10000 });
    const emojiOne = `party_${suffix}`;
    const emojiOneRenamed = `party2_${suffix}`;
    const emojiTwo = `wave_${suffix}`;
    await emojiPanel.locator('[data-emoji-name]').fill(emojiOne);
    await emojiPanel.locator('[data-emoji-file]').setInputFiles({ name: 'emoji.png', mimeType: 'image/png', buffer: onePixel });
    await emojiPanel.locator('[data-emoji-add]').click();
    const firstEmojiCard = emojiPanel.locator('.server-settings-emoji').filter({ hasText: `:${emojiOne}:` });
    await firstEmojiCard.waitFor({ state: 'visible', timeout: 10000 });
    const firstEmojiId = await firstEmojiCard.getAttribute('data-emoji-id');
    assert.ok(firstEmojiId, 'first emoji has an id');
    await firstEmojiCard.locator('[data-emoji-rename]').click();
    await firstEmojiCard.locator('[data-emoji-rename-input]').fill(emojiOneRenamed);
    await firstEmojiCard.locator('[data-emoji-rename-save]').click();
    const renamedEmojiCard = emojiPanel.locator(`.server-settings-emoji[data-emoji-id="${firstEmojiId}"]`);
    await renamedEmojiCard.filter({ hasText: `:${emojiOneRenamed}:` }).waitFor({ state: 'visible', timeout: 10000 });
    await emojiPanel.locator('[data-emoji-name]').fill(emojiTwo);
    await emojiPanel.locator('[data-emoji-file]').setInputFiles({ name: 'emoji2.png', mimeType: 'image/png', buffer: onePixel });
    await emojiPanel.locator('[data-emoji-add]').click();
    const secondEmojiCard = emojiPanel.locator('.server-settings-emoji').filter({ hasText: `:${emojiTwo}:` });
    await secondEmojiCard.waitFor({ state: 'visible', timeout: 10000 });
    const secondEmojiId = await secondEmojiCard.getAttribute('data-emoji-id');
    assert.ok(secondEmojiId, 'second emoji has an id');
    await secondEmojiCard.locator('[data-emoji-up]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Emoji order saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const emojiOrder = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/emojis`, {
        credentials: 'same-origin',
      });
      return ((await response.json()).emojis || []).map((emoji) => emoji.id);
    }, settingsGuildId);
    assert.equal(emojiOrder[0], secondEmojiId, 'emoji reorder moved the second emoji to the front');
    const secondEmojiCardAgain = emojiPanel.locator(`.server-settings-emoji[data-emoji-id="${secondEmojiId}"]`);
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await secondEmojiCardAgain.locator('[data-emoji-delete]').click();
    await secondEmojiCardAgain.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: `:${emojiTwo}: was deleted.` })
      .waitFor({ state: 'visible', timeout: 10000 });
    const renamedEmojiCardAgain = emojiPanel.locator(`.server-settings-emoji[data-emoji-id="${firstEmojiId}"]`);
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await renamedEmojiCardAgain.locator('[data-emoji-delete]').click();
    await renamedEmojiCardAgain.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: `:${emojiOneRenamed}: was deleted.` })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner adds, renames, reorders and deletes custom emoji');

    await settingsModal.locator('[data-server-settings-tab="stickers"]').click();
    const stickerPanel = settingsModal.locator('[data-server-settings-panel="stickers"]');
    await stickerPanel.locator('[data-sticker-form]').waitFor({ state: 'visible', timeout: 10000 });
    const stickerName = `sticker_${suffix}`;
    await stickerPanel.locator('[data-sticker-name]').fill(stickerName);
    await stickerPanel.locator('[data-sticker-description]').fill('For checks');
    await stickerPanel.locator('[data-sticker-file]').setInputFiles({ name: 'sticker.png', mimeType: 'image/png', buffer: onePixel });
    await stickerPanel.locator('[data-sticker-add]').click();
    const stickerCard = stickerPanel.locator('.server-settings-sticker').filter({ hasText: stickerName });
    await stickerCard.waitFor({ state: 'visible', timeout: 10000 });
    assert.match((await stickerCard.locator('img').getAttribute('src')) || '', /^\/api\/media\//);
    assert.match(await stickerCard.textContent(), /For checks/);
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await stickerCard.locator('[data-sticker-delete]').click();
    await stickerCard.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: `Sticker ${stickerName} was deleted.` })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner adds and deletes a sticker');

    await settingsModal.locator('[data-server-settings-tab="soundboard"]').click();
    const soundPanel = settingsModal.locator('[data-server-settings-panel="soundboard"]');
    await soundPanel.locator('[data-sound-form]').waitFor({ state: 'visible', timeout: 10000 });
    await soundPanel.locator('[data-sound-name]').fill('air horn');
    await soundPanel.locator('[data-sound-file]').setInputFiles({ name: 'horn.wav', mimeType: 'audio/wav', buffer: tinyWav() });
    await soundPanel.locator('[data-sound-add]').click();
    const soundRow = soundPanel.locator('.server-settings-sound').filter({ hasText: 'air horn' });
    await soundRow.waitFor({ state: 'visible', timeout: 10000 });
    await ownerPage.evaluate(() => {
      window.__playedSounds = [];
      window.Audio = class MockAudio {
        constructor(src) {
          this.src = String(src || '');
        }
        play() {
          window.__playedSounds.push(this.src);
          return Promise.resolve();
        }
      };
    });
    await soundRow.locator('[data-sound-play]').click();
    assert.ok(
      await until(async () => {
        const played = await ownerPage.evaluate(() => window.__playedSounds || []);
        return played.some((src) => /^\/api\/media\/[^/]+$/.test(src));
      }),
      'soundboard Play starts audio from the media route',
    );
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await soundRow.locator('[data-sound-delete]').click();
    await soundRow.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Sound air horn was deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner adds, plays and deletes a soundboard clip');

    await settingsModal.locator('[data-server-settings-tab="onboarding"]').click();
    const onboardingPanel = settingsModal.locator('[data-server-settings-panel="onboarding"]');
    await onboardingPanel.locator('[data-rule-add]').waitFor({ state: 'visible', timeout: 10000 });
    await onboardingPanel.locator('[data-rule-add]').click();
    await onboardingPanel.locator('[data-rule-title]').last().fill('Be kind');
    assert.equal(
      await onboardingPanel.locator('[data-rule-description]').last().getAttribute('maxlength'),
      '200',
      'rule details use the server limit',
    );
    await onboardingPanel.locator('[data-rule-description]').last().fill('Treat everyone with respect.');
    await onboardingPanel.locator('[data-rules-save]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Server rules saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await onboardingPanel.locator('[data-question-add]').click();
    await onboardingPanel.locator('[data-question-prompt]').last().fill('Why join?');
    await onboardingPanel.locator('[data-question-options]').last().fill('Friends\nLearning');
    await onboardingPanel.locator('[data-questions-save]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Join questions saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await onboardingPanel
      .locator('.server-settings-empty')
      .filter({ hasText: 'No requests are waiting.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const savedOnboarding = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/onboarding`, {
        credentials: 'same-origin',
      });
      const data = await response.json();
      return {
        rules: (data.rules || []).map((rule) => ({ title: rule.title, description: rule.description })),
        questions: (data.questions || []).map((question) => ({ prompt: question.prompt, options: question.options })),
      };
    }, settingsGuildId);
    assert.deepEqual(savedOnboarding.rules, [{ title: 'Be kind', description: 'Treat everyone with respect.' }]);
    assert.deepEqual(savedOnboarding.questions, [{ prompt: 'Why join?', options: ['Friends', 'Learning'] }]);
    note('owner saves onboarding rules and join questions');

    await settingsModal.locator('[data-server-settings-tab="welcome"]').click();
    const welcomePanel = settingsModal.locator('[data-server-settings-panel="welcome"]');
    await welcomePanel.locator('[data-welcome-form]').waitFor({ state: 'visible', timeout: 10000 });
    const welcomeChannelId = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch('/api/bootstrap', { credentials: 'same-origin' });
      const data = await response.json();
      const guild = (data.guilds || []).find((entry) => entry.id === guildId);
      const channel = ((guild && guild.channels) || []).find((entry) => entry.type === 'text');
      return channel ? channel.id : '';
    }, settingsGuildId);
    assert.ok(welcomeChannelId, 'welcome channel id');
    const welcomeDescription = `Welcome to ${renamedServer}`;
    await welcomePanel.locator('[data-welcome-enabled]').check();
    await welcomePanel.locator('[data-welcome-description]').fill(welcomeDescription);
    await welcomePanel.locator(`[data-welcome-channel="${welcomeChannelId}"]`).check();
    await welcomePanel.locator(`[data-welcome-channel-description="${welcomeChannelId}"]`).fill('Start here');
    await welcomePanel.locator('[data-welcome-save]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Welcome screen saved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const savedWelcome = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/welcome`, {
        credentials: 'same-origin',
      });
      return response.json();
    }, settingsGuildId);
    assert.equal(savedWelcome.enabled, true, 'welcome screen is on');
    assert.equal(savedWelcome.description, welcomeDescription, 'welcome description saved');
    assert.ok(
      (savedWelcome.channels || []).some(
        (channel) => channel.id === welcomeChannelId && channel.description === 'Start here',
      ),
      'featured channel saved with its note',
    );
    note('owner saves the welcome screen and a featured channel');
    const memberWelcome = memberPage.locator('[data-welcome-modal]');
    await memberWelcome.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await memberWelcome.textContent(), /Start here/, 'member sees the featured channel');
    await memberWelcome.locator('[data-welcome-continue]').click();
    await memberWelcome.waitFor({ state: 'hidden', timeout: 10000 });

    await settingsModal.locator('[data-server-settings-tab="webhooks"]').click();
    const webhookPanel = settingsModal.locator('[data-server-settings-panel="webhooks"]');
    await webhookPanel.locator('[data-webhook-form]').waitFor({ state: 'visible', timeout: 10000 });
    await webhookPanel.locator('[data-webhook-channel]').selectOption(welcomeChannelId);
    await webhookPanel.locator('[data-webhook-name]').fill('Build monitor');
    await webhookPanel.locator('[data-webhook-create]').click();
    await webhookPanel.locator('[data-webhook-url-box]').waitFor({ state: 'visible', timeout: 10000 });
    const firstWebhookUrl = await webhookPanel.locator('[data-webhook-url]').inputValue();
    assert.match(firstWebhookUrl, /\/api\/webhooks\/[0-9a-f-]+\/[A-Za-z0-9_-]+$/, 'webhook URL is shown with a token');
    const webhookCard = webhookPanel.locator('.server-settings-webhook').filter({ hasText: 'Build monitor' });
    await webhookCard.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await webhookCard.textContent(), new RegExp('#'));
    await webhookCard.locator('[data-webhook-rotate]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Webhook token rotated.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const rotatedWebhookUrl = await webhookPanel.locator('[data-webhook-url]').inputValue();
    assert.match(rotatedWebhookUrl, /\/api\/webhooks\//, 'rotated webhook URL is shown');
    assert.notEqual(rotatedWebhookUrl, firstWebhookUrl, 'rotating changes the webhook token');
    ownerPage.once('dialog', (dialog) => dialog.accept());
    const webhookCardAgain = webhookPanel.locator('.server-settings-webhook').filter({ hasText: 'Build monitor' });
    await webhookCardAgain.locator('[data-webhook-delete]').click();
    await webhookCardAgain.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Webhook deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner creates, rotates and deletes a webhook');

    await settingsModal.locator('[data-server-settings-tab="events"]').click();
    const eventsPanel = settingsModal.locator('[data-server-settings-panel="events"]');
    await eventsPanel.locator('[data-event-form]').waitFor({ state: 'visible', timeout: 10000 });
    const eventStart = new Date(Date.now() + 24 * 3600000);
    eventStart.setSeconds(0, 0);
    const eventEnd = new Date(eventStart.getTime() + 3600000);
    const eventTitle = `Game night ${suffix}`;
    await eventsPanel.locator('[data-event-title]').fill(eventTitle);
    await eventsPanel.locator('[data-event-location]').fill('Voice room');
    await eventsPanel.locator('[data-event-starts]').fill(localDateTime(eventStart.getTime()));
    await eventsPanel.locator('[data-event-ends]').fill(localDateTime(eventEnd.getTime()));
    await eventsPanel.locator('[data-event-save]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Event created.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const eventCard = eventsPanel.locator('.server-settings-event').filter({ hasText: eventTitle });
    await eventCard.waitFor({ state: 'visible', timeout: 10000 });
    const eventId = await eventCard.getAttribute('data-event-id');
    assert.ok(eventId, 'event has an id');
    await eventCard.locator('[data-event-going]').click();
    await until(async () => /Going 1/.test(await eventsPanel.locator('.server-settings-event').filter({ hasText: eventTitle }).textContent()));
    const draftEventTitle = `Draft event ${suffix}`;
    const eventCardForEdit = eventsPanel.locator('.server-settings-event').filter({ hasText: eventTitle });
    await eventCardForEdit.locator('[data-event-edit]').click();
    assert.equal(
      await eventsPanel.locator('[data-event-description]').getAttribute('maxlength'),
      '500',
      'event description uses the server limit',
    );
    await eventsPanel.locator('[data-event-title]').fill(draftEventTitle);
    await eventsPanel.locator('[data-event-description]').fill('Draft notes');
    const assertEventDraftKept = async () => {
      assert.equal(await eventsPanel.locator('[data-event-title]').inputValue(), draftEventTitle, 'event title draft kept');
      assert.equal(await eventsPanel.locator('[data-event-description]').inputValue(), 'Draft notes', 'event note draft kept');
      assert.equal(await eventsPanel.locator('[data-event-form]').getAttribute('data-event-id'), eventId, 'event edit mode kept');
      assert.equal(await eventsPanel.locator('[data-event-save]').textContent(), 'Save event', 'event save label kept');
    };
    await memberPage.locator('.guild-header [data-open-server-settings]').click();
    const memberEventsModal = memberPage.locator('[data-server-settings-modal]');
    await memberEventsModal.waitFor({ state: 'visible', timeout: 10000 });
    await memberEventsModal.locator('[data-server-settings-tab="events"]').click();
    const memberEventsPanel = memberEventsModal.locator('[data-server-settings-panel="events"]');
    const memberEventCard = memberEventsPanel.locator('.server-settings-event').filter({ hasText: eventTitle });
    await memberEventCard.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberEventsPanel.locator('[data-event-form]').count(), 0, 'member sees no event form');
    await memberEventCard.locator('[data-event-going]').click();
    await until(async () => /Going 2/.test(await memberEventCard.textContent()));
    await until(async () => /Going 2/.test(await eventsPanel.locator('.server-settings-event').filter({ hasText: eventTitle }).textContent()));
    await assertEventDraftKept();
    await memberEventCard.locator('[data-event-interested]').click();
    await until(async () => /Interested 1/.test(await memberEventCard.textContent()));
    await until(async () =>
      /Interested 1 · Going 1/.test(await eventsPanel.locator('.server-settings-event').filter({ hasText: eventTitle }).textContent()),
    );
    await assertEventDraftKept();
    await memberPage.keyboard.press('Escape');
    await memberEventsModal.waitFor({ state: 'hidden', timeout: 10000 });
    const editedEventTitle = `Game night edited ${suffix}`;
    await eventsPanel.locator('[data-event-title]').fill(editedEventTitle);
    await eventsPanel.locator('[data-event-save]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Event updated.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const editedEventCard = eventsPanel.locator('.server-settings-event').filter({ hasText: editedEventTitle });
    await editedEventCard.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await editedEventCard.textContent(), /Where: Voice room/);
    assert.match(await editedEventCard.textContent(), /Draft notes/);
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await editedEventCard.locator('[data-event-delete]').click();
    await editedEventCard.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Event deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner creates an event, RSVPs, edits and deletes it while a member RSVP updates live and keeps the draft');

    await settingsModal.locator('[data-server-settings-tab="members"]').click();
    const automodMemberRow = settingsModal.locator(
      `.server-settings-member[data-settings-member="${memberCheckId}"]`,
    );
    await automodMemberRow.waitFor({ state: 'visible', timeout: 10000 });
    const automodHelperBox = automodMemberRow.locator(
      `[data-member-role][data-role-id="${helperRole.id}"]`,
    );
    if (await automodHelperBox.isChecked()) {
      await automodHelperBox.uncheck();
      await settingsModal
        .locator('[data-server-settings-alert]')
        .filter({ hasText: 'Member roles saved.' })
        .waitFor({ state: 'visible', timeout: 10000 });
    }
    await settingsModal.locator('[data-server-settings-tab="automod"]').click();
    const automodPanel = settingsModal.locator('[data-server-settings-panel="automod"]');
    await automodPanel.locator('[data-automod-form]').waitFor({ state: 'visible', timeout: 10000 });
    await automodPanel.locator('[data-automod-name]').fill('No spoilers');
    await automodPanel.locator('[data-automod-words]').fill('spoilerword');
    await automodPanel.locator('[data-automod-create]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'AutoMod rule added.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const automodCard = automodPanel.locator('.server-settings-automod').filter({ hasText: 'No spoilers' });
    await automodCard.waitFor({ state: 'visible', timeout: 10000 });
    const automodRuleId = await automodCard.getAttribute('data-automod-rule');
    assert.ok(automodRuleId, 'AutoMod rule has an id');
    assert.match(await automodCard.textContent(), /1 phrase: spoilerword/);
    await automodCard.locator('[data-automod-toggle]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Rule paused.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => (await automodCard.locator('[data-automod-toggle]').textContent()).trim() === 'Paused');
    await automodCard.locator('[data-automod-toggle]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Rule turned on.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => (await automodCard.locator('[data-automod-toggle]').textContent()).trim() === 'On');
    await selectTextChannel(memberPage, channelName);
    member.expectConsoleError(/status of 403/);
    const blockedText = `spoilerword leak ${suffix}`;
    await memberPage.locator('[data-composer-input]').fill(blockedText);
    await memberPage.locator('[data-composer] [data-send-button]').click();
    await memberPage
      .locator('.composer-hint.error')
      .filter({ hasText: 'AutoMod blocked this message: No spoilers.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(
      await memberPage.locator('.message').filter({ hasText: blockedText }).count(),
      0,
      'blocked AutoMod message is not shown',
    );
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await automodCard.locator('[data-automod-delete]').click();
    await automodCard.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'AutoMod rule deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const automodAfter = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/automod`, {
        credentials: 'same-origin',
      });
      return (await response.json()).rules || [];
    }, settingsGuildId);
    assert.ok(!automodAfter.some((rule) => rule.id === automodRuleId), 'AutoMod rule removed on the server');
    await settingsModal.locator('[data-server-settings-tab="members"]').click();
    const restoreMemberRow = settingsModal.locator(
      `.server-settings-member[data-settings-member="${memberCheckId}"]`,
    );
    await restoreMemberRow.waitFor({ state: 'visible', timeout: 10000 });
    const restoreHelperBox = restoreMemberRow.locator(
      `[data-member-role][data-role-id="${helperRole.id}"]`,
    );
    if (!(await restoreHelperBox.isChecked())) {
      await restoreHelperBox.check();
      await settingsModal
        .locator('[data-server-settings-alert]')
        .filter({ hasText: 'Member roles saved.' })
        .waitFor({ state: 'visible', timeout: 10000 });
    }
    note('owner adds, pauses, turns on and deletes AutoMod, and AutoMod blocks a member message');

    const ownerId = initialGuild.members.find((member) => member.username === ownerUser.username)?.id;
    assert.ok(ownerId, 'owner is in the server snapshot');
    const seededEmail = `guest_${suffix}@example.test`;
    const emailSeed = new pg.Client({ connectionString: database.testUrl });
    await emailSeed.connect();
    try {
      await emailSeed.query(
        'INSERT INTO email_invites (id, guild_id, email, code, invited_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [randomUUID(), settingsGuildId, seededEmail, randomUUID().replace(/-/g, '').slice(0, 24), ownerId, Date.now()],
      );
    } finally {
      await emailSeed.end().catch(() => undefined);
    }
    await settingsModal.locator('[data-server-settings-tab="invites"]').click();
    const invitesPanel = settingsModal.locator('[data-server-settings-panel="invites"]');
    await invitesPanel.locator('[data-invite-form]').waitFor({ state: 'visible', timeout: 10000 });
    await invitesPanel.locator(`.server-settings-invite[data-invite-code="${settingsInviteCode}"]`).waitFor({ state: 'visible', timeout: 10000 });
    await invitesPanel.locator('[data-invite-max-uses]').fill('5');
    await invitesPanel.locator('[data-invite-expires-hours]').fill('2');
    await invitesPanel.locator('[data-invite-create]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Limited invite made.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const limitedCard = invitesPanel.locator('.server-settings-invite').filter({ hasText: 'Uses: 0 / 5' });
    await limitedCard.waitFor({ state: 'visible', timeout: 10000 });
    const limitedCode = await limitedCard.getAttribute('data-invite-code');
    assert.ok(limitedCode && limitedCode !== settingsInviteCode, 'limited invite has its own code');
    const inviteSettings = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/settings`, {
        credentials: 'same-origin',
      });
      return response.json();
    }, settingsGuildId);
    const storedLimited = (inviteSettings.invites || []).find((invite) => invite.code === limitedCode);
    assert.ok(storedLimited && storedLimited.maxUses === 5 && storedLimited.expiresAt, 'limited invite stored with limit and end time');
    ownerPage.once('dialog', (dialog) => dialog.accept());
    const limitedCardAgain = invitesPanel.locator(`.server-settings-invite[data-invite-code="${limitedCode}"]`);
    await limitedCardAgain.locator('[data-invite-revoke]').click();
    await limitedCardAgain.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Invite revoked.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const emailRow = invitesPanel.locator('.server-settings-email-row').filter({ hasText: seededEmail });
    await emailRow.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await emailRow.textContent(), /Pending/);
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await emailRow.locator('[data-email-invite-cancel]').click();
    await emailRow.waitFor({ state: 'detached', timeout: 10000 });
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Invitation cancelled.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('owner makes and revokes a limited invite and cancels an email invite');

    // Mail flow against a local Brevo mock and a second Rust server with mail configured.
    const mailMock = await startMailMock();
    let mailServer = null;
    let mailSession = null;
    try {
      mailServer = await startRustServer(database.testUrl, {
        BREVO_API_KEY: 'test-key',
        MAIL_FROM: 'no-reply@example.test',
        MAIL_FROM_NAME: 'Cove Test',
        BREVO_API_BASE: `${mailMock.base}/v3`,
        COVE_EMAIL_DEBUG: '0',
      });
      mailSession = await attachPage(browser, mailServer.base, null, 'mail');
      const mailPage = mailSession.page;
      await mailPage.goto('/login');
      await mailPage
        .locator('[data-auth-form][data-auth-mode="login"]')
        .waitFor({ state: 'visible', timeout: 15000 });
      await mailPage.locator('[data-auth-form] input[name="username"]').fill(ownerUser.username);
      await mailPage.locator('[data-auth-form] input[name="password"]').fill(PASSWORD);
      await mailPage.locator('[data-auth-form] button[type="submit"]').click();
      await mailPage.waitForURL((url) => url.pathname === '/app', { timeout: 15000 });
      await mailPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
      await mailPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
      const mailGuildPill = mailPage.locator(`[data-guild-rail] .guild-pill[title="${renamedServer}"]`);
      await mailGuildPill.waitFor({ state: 'visible', timeout: 15000 });
      await mailGuildPill.click();
      await waitGuildName(mailPage, renamedServer);
      const mailWelcome = mailPage.locator('[data-welcome-modal]');
      await mailWelcome.waitFor({ state: 'visible', timeout: 10000 });
      await mailWelcome.locator('[data-welcome-continue]').click();
      await mailPage.locator('.guild-header [data-open-server-settings]').click();
      const mailSettings = mailPage.locator('[data-server-settings-modal]');
      await mailSettings.waitFor({ state: 'visible', timeout: 10000 });
      await mailSettings.locator('[data-server-settings-tab="invites"]').click();
      const mailInvites = mailSettings.locator('[data-server-settings-panel="invites"]');
      await mailInvites.locator('[data-email-invite-form]').waitFor({ state: 'visible', timeout: 10000 });
      const mailAddress = `mailcheck_${suffix}@example.test`;
      await mailInvites.locator('[data-email-invite-address]').fill(mailAddress);
      await mailInvites.locator('[data-email-invite-send]').click();
      await mailSettings
        .locator('[data-server-settings-alert]')
        .filter({ hasText: `Invitation sent to ${mailAddress}.` })
        .waitFor({ state: 'visible', timeout: 10000 });
      const sentInviteRow = mailInvites.locator('.server-settings-email-row').filter({ hasText: mailAddress });
      await sentInviteRow.waitFor({ state: 'visible', timeout: 10000 });
      assert.match(await sentInviteRow.textContent(), /Pending/);
      const sentMail = [...mailMock.requests]
        .reverse()
        .find(
          (entry) =>
            entry.url.endsWith('/smtp/email') &&
            entry.body &&
            Array.isArray(entry.body.to) &&
            entry.body.to.some((to) => String(to.email || '').toLowerCase() === mailAddress),
        );
      assert.ok(sentMail, 'mock mail server received the invitation email');
      assert.equal(sentMail.headers['api-key'], 'test-key', 'mail request uses the Brevo API key header');
      assert.ok(String(sentMail.body.subject || '').includes(renamedServer), 'mail subject names the server');
      assert.ok(String(sentMail.body.htmlContent || '').includes('/invite/'), 'mail HTML has an invite link');
      const mailBodyText = `${sentMail.body.textContent || ''}\n${sentMail.body.htmlContent || ''}`;
      const mailCodeMatch = mailBodyText.match(/\/invite\/([0-9a-f]{24})/);
      assert.ok(mailCodeMatch, 'invitation email has a 24 hex invite code');
      const emailInviteCode = mailCodeMatch[1];
      const mailPreviewApi = await request.newContext({ baseURL: mailServer.base });
      try {
        const previewResponse = await mailPreviewApi.get(`/api/invite-email/${emailInviteCode}`);
        assert.ok(previewResponse.ok(), `email invite preview status: ${previewResponse.status()}`);
        assert.equal((await previewResponse.json()).guildName, renamedServer, 'email invite preview names the server');
      } finally {
        await mailPreviewApi.dispose().catch(() => undefined);
      }
      const mailInvitee = await registerUser(mailServer.base, `mailcheck_${suffix}`, 'Mail Check', mailMock);
      const mailAcceptApi = await request.newContext({ baseURL: mailServer.base, storageState: mailInvitee.state });
      try {
        const acceptResponse = await mailAcceptApi.post(`/api/invite-email/${emailInviteCode}/accept`, { data: {} });
        const acceptText = await acceptResponse.text();
        assert.ok(acceptResponse.ok(), `email invite accept status: ${acceptResponse.status()} ${acceptText}`);
        const accepted = JSON.parse(acceptText);
        assert.equal(accepted.guild && accepted.guild.id, settingsGuildId, 'email invite joins the right server');
      } finally {
        await mailAcceptApi.dispose().catch(() => undefined);
      }
      await mailSettings.locator('[data-server-settings-tab="invites"]').click();
      await until(async () => /Joined/.test(await sentInviteRow.textContent()));
      note('mail invite sends through Brevo mock, shows in the UI, previews and joins the server');
    } finally {
      if (mailSession?.context) await mailSession.context.close().catch(() => undefined);
      if (mailServer) await stopAll(mailServer, null);
      await mailMock.close().catch(() => undefined);
    }

    await settingsModal.locator('[data-server-settings-tab="danger"]').click();
    const dangerPanel = settingsModal.locator('[data-server-settings-panel="danger"]');
    await dangerPanel.locator('[data-danger-delete]').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await dangerPanel.locator('[data-danger-leave]').isDisabled(), true, 'owner cannot leave the server');
    await ownerPage.keyboard.press('Escape');
    await settingsModal.waitFor({ state: 'hidden', timeout: 10000 });
    const ownerWelcome = ownerPage.locator('[data-welcome-modal]');
    await ownerWelcome.waitFor({ state: 'visible', timeout: 10000 });
    await ownerWelcome.locator('[data-welcome-continue]').click();
    note('owner sees the danger zone and cannot leave as owner');

    await memberPage.locator('.guild-header [data-open-server-settings]').click();
    const memberNewTabs = memberPage.locator('[data-server-settings-modal]');
    await memberNewTabs.waitFor({ state: 'visible', timeout: 10000 });
    for (const tab of ['emoji', 'stickers', 'soundboard', 'onboarding', 'welcome', 'webhooks', 'events', 'invites', 'danger']) {
      assert.ok(
        await memberNewTabs.locator(`[data-server-settings-tab="${tab}"]`).isVisible(),
        `member can open the ${tab} tab`,
      );
    }
    await memberNewTabs.locator('[data-server-settings-tab="emoji"]').click();
    await memberNewTabs.locator('[data-server-settings-panel="emoji"] .server-settings-empty, [data-server-settings-panel="emoji"] .server-settings-asset-grid').first().waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberNewTabs.locator('[data-emoji-form]').count(), 0, 'member sees no emoji form');
    await memberNewTabs.locator('[data-server-settings-tab="welcome"]').click();
    await memberNewTabs.locator('[data-server-settings-panel="welcome"]').filter({ hasText: 'Welcome screen is on.' }).waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberNewTabs.locator('[data-welcome-form]').count(), 0, 'member sees no welcome form');
    await memberNewTabs.locator('[data-server-settings-tab="webhooks"]').click();
    await memberNewTabs.locator('[data-server-settings-panel="webhooks"]').filter({ hasText: 'Only staff with Manage server' }).waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberNewTabs.locator('[data-webhook-form]').count(), 0, 'member sees no webhook form');
    await memberNewTabs.locator('[data-server-settings-tab="invites"]').click();
    await memberNewTabs
      .locator('[data-server-settings-panel="invites"]')
      .filter({ hasText: 'Only server owners and admins can manage invites.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberNewTabs.locator('[data-invite-form]').count(), 0, 'member sees no invite form');
    await memberNewTabs.locator('[data-server-settings-tab="danger"]').click();
    const memberDanger = memberNewTabs.locator('[data-server-settings-panel="danger"]');
    await memberDanger.locator('[data-danger-leave]').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await memberDanger.locator('[data-danger-delete]').count(), 0, 'member sees no delete server control');
    assert.equal(await memberDanger.locator('[data-danger-leave]').isDisabled(), false, 'member can leave from the danger zone');
    await memberPage.keyboard.press('Escape');
    await memberNewTabs.waitFor({ state: 'hidden', timeout: 10000 });
    note('member sees the new server settings tabs without staff controls');

    restricted = await attachPage(browser, base, memberUser, 'restricted');
    await restricted.context.route('**/api/bootstrap*', async (route) => {
      const response = await route.fetch();
      if (!response.ok()) {
        await route.fulfill({ response });
        return;
      }
      const data = await response.json();
      const myId = data.user && data.user.id;
      for (const guild of data.guilds || []) {
        for (const entry of guild.members || []) {
          if (entry.id !== myId) continue;
          entry.permissions = (entry.permissions || []).filter(
            (name) =>
              name !== 'manageGuild' && name !== 'manageChannels' && name !== 'createInvites',
          );
        }
      }
      await route.fulfill({
        status: response.status(),
        contentType: 'application/json',
        body: JSON.stringify(data),
      });
    });
    await restricted.page.goto('/app');
    await restricted.page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await restricted.page.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    await restricted.page
      .locator(`[data-guild-rail] .guild-pill[data-guild-id="${joinedGuildId}"]`)
      .click();
    await waitGuildName(restricted.page, renamedServer);
    const restrictedWelcome = restricted.page.locator('[data-welcome-modal]');
    await restrictedWelcome.waitFor({ state: 'visible', timeout: 10000 });
    await restrictedWelcome.locator('[data-welcome-continue]').click();
    assert.ok(
      await restricted.page.locator('[data-open-channel-settings]').isHidden(),
      'restricted member cannot see channel settings',
    );
    await restricted.page.locator('.guild-header [data-open-guild-modal]').click();
    const restrictedModal = restricted.page.locator('[data-guild-modal]');
    await restrictedModal.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(
      await restrictedModal.locator('[data-guild-rename]').isHidden(),
      'restricted member cannot see rename controls',
    );
    assert.ok(
      await restrictedModal.locator('[data-guild-channel-create]').isHidden(),
      'restricted member cannot see channel creation controls',
    );
    assert.ok(
      await restrictedModal.locator('[data-guild-invite-section]').isHidden(),
      'restricted member cannot see invite controls',
    );
    assert.ok(
      await restrictedModal.locator('[data-guild-leave]').isVisible(),
      'restricted member can still leave the server',
    );
    assert.deepEqual(
      restricted.errors,
      [],
      `restricted browser errors: ${restricted.errors.join('; ')}`,
    );
    await restricted.context.close();
    restricted = null;
    note('members without permission do not see rename, channel or invite controls');

    // Leaving the server.
    await memberPage.locator('.guild-header [data-open-guild-modal]').click();
    const leaveModal = memberPage.locator('[data-guild-modal]');
    await leaveModal.waitFor({ state: 'visible', timeout: 10000 });
    memberPage.once('dialog', (dialog) => dialog.accept());
    await leaveModal.locator('[data-guild-leave]').click();
    await leaveModal.waitFor({ state: 'hidden', timeout: 15000 });
    await memberPage.waitForFunction(
      (leftName) => {
        const node = document.querySelector('[data-guild-name]');
        return Boolean(node && node.textContent.trim() !== leftName);
      },
      renamedServer,
      { timeout: 15000 },
    );
    assert.equal(
      await memberPage.locator('[data-guild-rail] .guild-pill[title="' + renamedServer + '"]').count(),
      0,
      'left server is removed from the rail',
    );
    note('member left the server through the server dialog');

    // A brand-new account keeps the invite from login through register and
    // email verification, then lands on the prefilled join dialog.
    const newUsername = `new_${suffix}`;
    newcomer = await attachPage(browser, base, null, 'newcomer');
    const newcomerPage = newcomer.page;
    await newcomerPage.goto(inviteLink);
    await newcomerPage
      .locator('[data-auth-form][data-auth-mode="login"]')
      .waitFor({ state: 'visible', timeout: 15000 });
    const registerLink = newcomerPage.locator('.auth-switch a[href*="/register"]');
    assert.ok(
      await until(async () => {
        const href = await registerLink.getAttribute('href');
        return Boolean(
          href &&
            new URL(href, base).searchParams.get('next') === `/app?invite=${inviteMatch[1]}`,
        );
      }),
      'register link keeps the invite next target',
    );
    await registerLink.click();
    await newcomerPage.waitForURL(
      (url) =>
        url.pathname === '/register' && url.searchParams.get('next') === `/app?invite=${inviteMatch[1]}`,
      { timeout: 15000 },
    );
    await newcomerPage
      .locator('[data-auth-form][data-auth-mode="register"]')
      .waitFor({ state: 'visible', timeout: 10000 });
    await newcomerPage.locator('[data-auth-form] input[name="username"]').fill(newUsername);
    await newcomerPage.locator('[data-auth-form] input[name="displayName"]').fill('Newcomer Check');
    await newcomerPage.locator('[data-auth-form] input[name="email"]').fill(`${newUsername}@example.test`);
    await newcomerPage.locator('[data-auth-form] input[name="password"]').fill(PASSWORD);
    await newcomerPage.locator('[data-auth-form] button[type="submit"]').click();
    await newcomerPage.waitForURL(
      (url) =>
        url.pathname === '/verify-email' &&
        url.searchParams.get('next') === `/app?invite=${inviteMatch[1]}`,
      { timeout: 15000 },
    );
    assert.equal(
      await newcomerPage.locator('[data-auth-form] input[name="username"]').inputValue(),
      newUsername,
      'verify-email page keeps the new username',
    );
    const verificationCode = await newcomerPage
      .locator('[data-auth-form] input[name="code"]')
      .inputValue();
    assert.match(verificationCode, /^\d{6}$/, 'verification code prefilled from sign-up');
    const loginBackLink = newcomerPage.locator('.auth-switch a[href*="/login"]').first();
    assert.ok(
      await until(async () => {
        const href = await loginBackLink.getAttribute('href');
        return Boolean(
          href &&
            new URL(href, base).searchParams.get('next') === `/app?invite=${inviteMatch[1]}`,
        );
      }),
      'verify-email link keeps the invite next target',
    );
    await newcomerPage.locator('[data-auth-form] button[type="submit"]').click();
    await newcomerPage.waitForURL(
      (url) => url.pathname === '/app' && url.searchParams.get('invite') === inviteMatch[1],
      { timeout: 15000 },
    );
    await newcomerPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await newcomerPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    const newcomerModal = newcomerPage.locator('[data-guild-modal]');
    await newcomerModal.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(
      await newcomerModal.locator('[data-guild-join] input[name="invite"]').inputValue(),
      inviteMatch[1],
      'new account lands on the prefilled join dialog',
    );
    await newcomerModal.locator('[data-guild-join] button[type="submit"]').click();
    await newcomerModal.waitFor({ state: 'hidden', timeout: 15000 });
    await waitGuildName(newcomerPage, renamedServer);
    const newcomerWelcome = newcomerPage.locator('[data-welcome-modal]');
    await newcomerWelcome.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await newcomerWelcome.textContent(), new RegExp(welcomeDescription), 'new member sees the welcome description');
    assert.match(await newcomerWelcome.textContent(), /Start here/, 'new member sees the featured channel description');
    assert.equal(await newcomerWelcome.evaluate((node) => node.contains(document.activeElement)), true, 'welcome dialog receives focus');
    await newcomerWelcome.locator(`[data-welcome-channel="${welcomeChannelId}"]`).click();
    await newcomerWelcome.waitFor({ state: 'hidden', timeout: 10000 });
    await until(async () => (await newcomerPage.locator('.channel-row.active').getAttribute('data-channel-id')) === welcomeChannelId);
    await newcomerPage.reload();
    await newcomerPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    await waitGuildName(newcomerPage, renamedServer);
    await until(async () => (await newcomerPage.locator('.channel-row.active').getAttribute('data-channel-id')) === welcomeChannelId);
    assert.equal(await newcomerWelcome.isHidden(), true, 'welcome stays dismissed after reload');
    note('new member sees the welcome screen and opens its featured channel');
    await newcomerPage.locator('.guild-header [data-open-server-settings]').click();
    const newcomerSettings = newcomerPage.locator('[data-server-settings-modal]');
    await newcomerSettings.waitFor({ state: 'visible', timeout: 10000 });
    await newcomerSettings.locator('[data-server-settings-tab="danger"]').click();
    const newcomerDanger = newcomerSettings.locator('[data-server-settings-panel="danger"]');
    await newcomerDanger.locator('[data-danger-leave]').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await newcomerDanger.locator('[data-danger-delete]').count(), 0, 'newcomer sees no delete server control');
    newcomerPage.once('dialog', (dialog) => dialog.accept());
    await newcomerDanger.locator('[data-danger-leave]').click();
    await newcomerSettings.waitFor({ state: 'hidden', timeout: 10000 });
    await until(async () =>
      await newcomerPage.evaluate(
        (leavingName) =>
          !Array.from(document.querySelectorAll('[data-guild-rail] .guild-pill')).some(
            (pill) => pill.getAttribute('title') === leavingName,
          ),
        renamedServer,
      ),
    );
    await newcomerPage
      .locator('[data-toast-stack] .toast')
      .filter({ hasText: 'You left the server.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    note('new member left the server through the danger zone');
    assert.deepEqual(newcomer.errors, [], `newcomer browser errors: ${newcomer.errors.join('; ')}`);
    await newcomer.context.close();
    newcomer = null;
    note('new account kept the invite through register and verify-email to the join dialog');

    // Onboarding review queue: enable screening and review, then approve one
    // pending member and deny another.
    await settingsButton.click();
    await settingsModal.waitFor({ state: 'visible', timeout: 10000 });
    await settingsModal.locator('[data-server-settings-tab="onboarding"]').click();
    const reviewOnboardingPanel = settingsModal.locator('[data-server-settings-panel="onboarding"]');
    await reviewOnboardingPanel.locator('[data-onboarding-review]').waitFor({ state: 'visible', timeout: 10000 });
    await reviewOnboardingPanel.locator('[data-onboarding-screening]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Membership screening is on.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => await reviewOnboardingPanel.locator('[data-onboarding-review]').isEnabled());
    await reviewOnboardingPanel.locator('[data-onboarding-review]').click();
          await settingsModal
        .locator('[data-server-settings-alert]')
        .filter({ hasText: 'Join review is on.' })
        .waitFor({ state: 'visible', timeout: 10000 });
    const gateUser = await registerUser(base, `gate_${suffix}`, 'Gate Check');
    const gateJoinApi = await request.newContext({ baseURL: base, storageState: gateUser.state });
    try {
      const joinResponse = await gateJoinApi.post(`/api/invites/${settingsInviteCode}`, { data: {} });
      assert.ok(joinResponse.ok(), `gate user join status: ${joinResponse.status()}`);
    } finally {
      await gateJoinApi.dispose().catch(() => undefined);
    }
    gate = await newPage(browser, base, gateUser, 'gate');
    const gatePage = gate.page;
    const gatePill = gatePage.locator(`[data-guild-rail] .guild-pill[title="${renamedServer}"]`);
    await gatePill.waitFor({ state: 'visible', timeout: 15000 });
    await gatePill.click();
    await waitGuildName(gatePage, renamedServer);
    const gateOverlay = gatePage.locator('[data-onboarding-gate]');
    await gateOverlay.waitFor({ state: 'visible', timeout: 15000 });
    await gateOverlay.locator('[data-onboarding-rule]').first().waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await gateOverlay.textContent(), /Welcome to/, 'member gate title');
    assert.equal(
      await gatePage.locator('[data-composer-input]').isDisabled(),
      true,
      'composer input is disabled while onboarding is required',
    );
    assert.match(await gateOverlay.textContent(), /Be kind/, 'member gate shows the rule');
    assert.match(await gateOverlay.textContent(), /Why join\?/, 'member gate shows the join question');
    assert.equal(
      await gateOverlay.locator('[data-onboarding-accept]').isDisabled(),
      true,
      'accept is disabled until every question has an answer',
    );
    await gateOverlay.locator('[data-onboarding-dismiss]').click();
    await gateOverlay.waitFor({ state: 'hidden', timeout: 10000 });
    const gateWelcome = gatePage.locator('[data-welcome-modal]');
    await gateWelcome.waitFor({ state: 'visible', timeout: 10000 });
    await gateWelcome.locator('[data-welcome-continue]').click();
    const gateBanner = gatePage.locator('[data-chat-lock-banner]');
    await gateBanner.filter({ hasText: 'Read and accept the server rules' }).waitFor({ state: 'visible', timeout: 10000 });
    await gateBanner.locator('[data-chat-lock-open]').click();
    await gateOverlay.waitFor({ state: 'visible', timeout: 10000 });
    await gateOverlay.locator('[data-onboarding-question] input[type="radio"]').first().check();
    assert.equal(
      await gateOverlay.locator('[data-onboarding-accept]').isEnabled(),
      true,
      'accept is enabled after the question is answered',
    );
    await gateOverlay.locator('[data-onboarding-accept]').click();
    await gateOverlay.locator('[data-onboarding-pending]').waitFor({ state: 'visible', timeout: 10000 });
    assert.match(await gateOverlay.textContent(), /Waiting for approval/, 'gate shows the pending state');
    assert.match(await gateBanner.textContent(), /waiting for approval/i, 'banner shows the pending state');
    await gateOverlay.locator('[data-onboarding-dismiss]').click();
    await gateOverlay.waitFor({ state: 'hidden', timeout: 10000 });
    await gateBanner.locator('[data-chat-lock-open]').click();
    await gateOverlay.locator('[data-onboarding-pending]').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await gateOverlay.evaluate((node) => node.contains(document.activeElement)), true, 'focus moves into the pending-review dialog');
    const gateReviewRow = reviewOnboardingPanel
      .locator('[data-onboarding-review-user]')
      .filter({ hasText: 'Gate Check' });
    await gateReviewRow.waitFor({ state: 'visible', timeout: 15000 });
    await gateReviewRow.locator('[data-review-approve]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Request approved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await gateReviewRow.waitFor({ state: 'detached', timeout: 10000 });
    await gatePage
      .locator('[data-toast-stack] .toast')
      .filter({ hasText: `Your request to join ${renamedServer} was approved.` })
      .waitFor({ state: 'visible', timeout: 15000 });
    await gateOverlay.waitFor({ state: 'hidden', timeout: 10000 });
    await gateBanner.waitFor({ state: 'hidden', timeout: 10000 });
    assert.ok(
      await until(async () => {
        const cls = (await gatePage.locator('[data-composer]').getAttribute('class')) || '';
        return !cls.includes('disabled') && !(await gatePage.locator('[data-composer-input]').isDisabled());
      }),
      'composer unlocks after the join request is approved',
    );
    const gateMessage = `gate-message-${suffix}`;
    await sendMessage(gatePage, gateMessage);
    await waitMessage(gatePage, gateMessage);
    assert.deepEqual(gate.errors, [], `gate browser errors: ${gate.errors.join('; ')}`);
    await gate.context.close();
    gate = null;
    note('member onboarding gate takes answers, waits for review and unlocks after approval');
    const joinAndAcceptOnboarding = async (user) => {
      const onboardingApi = await request.newContext({ baseURL: base, storageState: user.state });
      try {
        const joinResponse = await onboardingApi.post(`/api/invites/${settingsInviteCode}`, { data: {} });
        assert.ok(
          joinResponse.ok(),
          `onboarding join status: ${joinResponse.status()} ${await joinResponse.text()}`,
        );
        const configResponse = await onboardingApi.get(`/api/guilds/${settingsGuildId}/onboarding`);
        const config = await configResponse.json();
        const answers = (config.questions || []).map((question) => ({
          questionId: question.id,
          optionIndex: 0,
        }));
        const acceptResponse = await onboardingApi.post(
          `/api/guilds/${settingsGuildId}/onboarding/accept`,
          { data: { answers } },
        );
        const accepted = await acceptResponse.json();
        assert.ok(
          acceptResponse.ok(),
          `onboarding accept status: ${acceptResponse.status()} ${JSON.stringify(accepted)}`,
        );
        return accepted;
      } finally {
        await onboardingApi.dispose().catch(() => undefined);
      }
    };
    const pendingAccept = await joinAndAcceptOnboarding(declinedUser);
    assert.equal(pendingAccept.pending, true, 'screening with review marks the member pending');
    const pendingReviewRow = reviewOnboardingPanel
      .locator('[data-onboarding-review-user]')
      .filter({ hasText: 'Request Check' });
    await pendingReviewRow.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await pendingReviewRow.textContent(), /Why join\?: Friends/);
    await pendingReviewRow.locator('[data-review-approve]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Request approved.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await pendingReviewRow.waitFor({ state: 'detached', timeout: 10000 });
    const denyUser = await registerUser(base, `deny_${suffix}`, 'Deny Check');
    const denyAccept = await joinAndAcceptOnboarding(denyUser);
    assert.equal(denyAccept.pending, true, 'second pending member waits in the queue');
    const denyReviewRow = reviewOnboardingPanel
      .locator('[data-onboarding-review-user]')
      .filter({ hasText: 'Deny Check' });
    await denyReviewRow.waitFor({ state: 'visible', timeout: 15000 });
    await denyReviewRow.locator('[data-review-deny]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'Request denied.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await denyReviewRow.waitFor({ state: 'detached', timeout: 10000 });
    const afterReview = await readGuildSnapshot(settingsGuildId);
    assert.ok(
      afterReview.members.some((member) => member.username === declinedUser.username),
      'approved member stays in the server',
    );
    assert.ok(
      !afterReview.members.some((member) => member.username === denyUser.username),
      'denied member is removed from the server',
    );
    const reviewQueue = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/onboarding/review`, {
        credentials: 'same-origin',
      });
      return (await response.json()).requests || [];
    }, settingsGuildId);
    assert.equal(reviewQueue.length, 0, 'review queue is empty after decisions');
    note('owner enables screening and review, then approves one member and denies another');

    await settingsModal.locator('[data-server-settings-tab="invites"]').click();
    const rotatePanel = settingsModal.locator('[data-server-settings-panel="invites"]');
    await rotatePanel.locator('[data-invite-rotate]').waitFor({ state: 'visible', timeout: 10000 });
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await rotatePanel.locator('[data-invite-rotate]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'New invite code made. The old one is dead.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => (await rotatePanel.locator('.server-settings-invite').count()) === 1);
    const rotatedInviteCode = await rotatePanel.locator('.server-settings-invite').first().getAttribute('data-invite-code');
    assert.ok(rotatedInviteCode && rotatedInviteCode !== settingsInviteCode, 'rotated invite code is new');
    const rotatedSettings = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/settings`, {
        credentials: 'same-origin',
      });
      return response.json();
    }, settingsGuildId);
    assert.ok(
      (rotatedSettings.invites || []).some((invite) => invite.code === rotatedInviteCode) &&
        !(rotatedSettings.invites || []).some((invite) => invite.code === settingsInviteCode),
      'rotated code replaces the old invite on the server',
    );
    note('owner rotates the server invite code');

    // A disposable server: rotate its invite, then delete it from the danger zone.
    const disposeName = `Dispose ${suffix}`;
    const disposeId = await ownerPage.evaluate(async (name) => {
      const response = await fetch('/api/guilds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ name }),
      });
      const data = await response.json();
      return data && data.guild ? data.guild.id : '';
    }, disposeName);
    assert.ok(disposeId, 'disposable server created');
    await ownerPage.reload();
    await ownerPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await ownerPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    const disposePill = ownerPage.locator(`[data-guild-rail] .guild-pill[title="${disposeName}"]`);
    await disposePill.waitFor({ state: 'visible', timeout: 15000 });
    await disposePill.click();
    await waitGuildName(ownerPage, disposeName);
    await ownerPage.locator('.guild-header [data-open-server-settings]').click();
    const disposeSettings = ownerPage.locator('[data-server-settings-modal]');
    await disposeSettings.waitFor({ state: 'visible', timeout: 10000 });
    await disposeSettings.locator('[data-server-settings-tab="invites"]').click();
    const disposeInvites = disposeSettings.locator('[data-server-settings-panel="invites"]');
    await disposeInvites.locator('[data-invite-form]').waitFor({ state: 'visible', timeout: 10000 });
    const disposeOldCode = await disposeInvites.locator('.server-settings-invite').first().getAttribute('data-invite-code');
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await disposeInvites.locator('[data-invite-rotate]').click();
    await settingsModal
      .locator('[data-server-settings-alert]')
      .filter({ hasText: 'New invite code made. The old one is dead.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    await until(async () => {
      const code = await disposeInvites.locator('.server-settings-invite').first().getAttribute('data-invite-code');
      return Boolean(code && code !== disposeOldCode);
    });
    await disposeSettings.locator('[data-server-settings-tab="danger"]').click();
    const disposeDanger = disposeSettings.locator('[data-server-settings-panel="danger"]');
    await disposeDanger.locator('[data-danger-delete]').waitFor({ state: 'visible', timeout: 10000 });
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await disposeDanger.locator('[data-danger-delete]').click();
    await disposeSettings.waitFor({ state: 'hidden', timeout: 15000 });
    await until(async () => (await ownerPage.locator(`[data-guild-rail] .guild-pill[title="${disposeName}"]`).count()) === 0);
    await ownerPage
      .locator('[data-toast-stack] .toast')
      .filter({ hasText: 'Server deleted.' })
      .waitFor({ state: 'visible', timeout: 10000 });
    const guildsAfterDelete = await ownerPage.evaluate(async () => {
      const response = await fetch('/api/bootstrap', { credentials: 'same-origin' });
      const data = await response.json();
      return (data.guilds || []).map((guild) => guild.id);
    });
    assert.ok(!guildsAfterDelete.includes(disposeId), 'disposable server is deleted on the server');
    note('owner rotates an invite and deletes a disposable server from the danger zone');

    // Hold an image update response while another session deletes the test server.
    const raceName = `Picture race ${suffix}`;
    const raceId = await ownerPage.evaluate(async (name) => {
      const response = await fetch('/api/guilds', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ name }),
      });
      const data = await response.json();
      return data && data.guild ? data.guild.id : '';
    }, raceName);
    assert.ok(raceId, 'picture race server created');
    await ownerPage.reload();
    const racePill = ownerPage.locator(`[data-guild-id="${raceId}"]`);
    await racePill.waitFor({ state: 'visible', timeout: 15000 });
    await racePill.click();
    await waitGuildName(ownerPage, raceName);
    await ownerPage.locator('.guild-header [data-open-server-settings]').click();
    const raceSettings = ownerPage.locator('[data-server-settings-modal]');
    await raceSettings.waitFor({ state: 'visible', timeout: 10000 });
    let releasePicture;
    let notifyPicture;
    const pictureHeld = new Promise((resolve) => { notifyPicture = resolve; });
    const pictureRelease = new Promise((resolve) => { releasePicture = resolve; });
    const raceUrl = `${base}/api/guilds/${raceId}`;
    const holdPicture = async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch();
      notifyPicture(response.status());
      await pictureRelease;
      await route.fulfill({ response });
    };
    await ownerPage.route(raceUrl, holdPicture);
    const pictureResponse = ownerPage.waitForResponse((response) => response.url() === raceUrl && response.request().method() === 'PATCH');
    try {
      await raceSettings.locator('[data-server-picture-file="icon"]').setInputFiles(picture);
      assert.equal(await Promise.race([pictureHeld, sleep(15000).then(() => 'timeout')]), 200, 'picture update reached the server');
      const raceApi = await request.newContext({ baseURL: base, storageState: ownerUser.state });
      try {
        const deleted = await raceApi.delete(`/api/guilds/${raceId}`);
        assert.ok(deleted.ok(), `picture race delete status: ${deleted.status()}`);
      } finally {
        await raceApi.dispose();
      }
      await racePill.waitFor({ state: 'detached', timeout: 15000 });
    } finally {
      releasePicture();
    }
    await pictureResponse;
    await ownerPage.unroute(raceUrl, holdPicture);
    await sleep(500);
    assert.equal(await racePill.count(), 0, 'late picture response does not restore deleted server');
    note('a delayed picture update does not restore a deleted server');

    const transferName = `Transfer ${suffix}`;
    const transferId = await ownerPage.evaluate(async (name) => {
      const response = await fetch('/api/guilds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ name }),
      });
      const data = await response.json();
      return data && data.guild ? data.guild.id : '';
    }, transferName);
    assert.ok(transferId, 'transfer test server created');
    const transferCode = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/settings`, {
        credentials: 'same-origin',
      });
      const data = await response.json();
      return (data.invites && data.invites[0] && data.invites[0].code) || '';
    }, transferId);
    assert.ok(transferCode, 'transfer test invite code');
    const transferJoinApi = await request.newContext({ baseURL: base, storageState: memberUser.state });
    try {
      const joinResponse = await transferJoinApi.post(`/api/invites/${transferCode}`, { data: {} });
      assert.ok(joinResponse.ok(), `transfer join status: ${joinResponse.status()}`);
    } finally {
      await transferJoinApi.dispose().catch(() => undefined);
    }
    await ownerPage.reload();
    await ownerPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await ownerPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    const transferPill = ownerPage.locator(`[data-guild-rail] .guild-pill[title="${transferName}"]`);
    await transferPill.waitFor({ state: 'visible', timeout: 15000 });
    await transferPill.click();
    await waitGuildName(ownerPage, transferName);
    await ownerPage.locator('.guild-header [data-open-server-settings]').click();
    const transferSettings = ownerPage.locator('[data-server-settings-modal]');
    await transferSettings.waitFor({ state: 'visible', timeout: 10000 });
    await transferSettings.locator('[data-server-settings-tab="members"]').click();
    const transferPanel = transferSettings.locator('[data-server-settings-panel="members"]');
    const transferRow = transferPanel.locator(
      `.server-settings-member[data-settings-member="${memberCheckId}"]`,
    );
    await transferRow.locator(`[data-member-transfer="${memberCheckId}"]`).waitFor({ state: 'visible', timeout: 10000 });
    ownerPage.once('dialog', (dialog) => dialog.accept());
    await transferRow.locator(`[data-member-transfer="${memberCheckId}"]`).click();
    await transferSettings
      .locator('[data-server-settings-alert]')
      .filter({ hasText: `Member Check now owns ${transferName}.` })
      .waitFor({ state: 'visible', timeout: 10000 });
    const afterTransfer = await ownerPage.evaluate(async (guildId) => {
      const response = await fetch('/api/bootstrap', { credentials: 'same-origin' });
      const data = await response.json();
      const guild = (data.guilds || []).find((entry) => entry.id === guildId);
      return {
        role: guild ? guild.role : null,
        members: guild
          ? (guild.members || []).map((member) => ({ id: member.id, role: member.role }))
          : [],
      };
    }, transferId);
    assert.equal(
      afterTransfer.members.find((member) => member.id === memberCheckId)?.role,
      'owner',
      'target member becomes the server owner',
    );
    assert.equal(
      afterTransfer.members.find((member) => member.id === ownerId)?.role,
      'admin',
      'old owner becomes an admin',
    );
    note('owner hands over a server to another member from Members settings');

    // Public directory: list a server with tags, find it as a guest, then
    // open the Join link with an account and confirm the membership.
    const dirOwner = await registerUser(base, `dir_${suffix}`, 'Directory Owner');
    const dirOwnerApi = await request.newContext({ baseURL: base, storageState: dirOwner.state });
    const dirJoinUser = await registerUser(base, `dirj_${suffix}`, 'Directory Joiner');
    let dirGuildId = '';
    let dirGuildName = `Public ${suffix}`;
    try {
      const bootResponse = await dirOwnerApi.get('/api/bootstrap');
      const boot = await bootResponse.json();
      const starter = (boot.guilds || []).find((guild) => guild.role === 'owner');
      assert.ok(starter, 'directory owner starts with a server');
      dirGuildId = starter.id;
      const listed = await dirOwnerApi.patch(`/api/guilds/${encodeURIComponent(dirGuildId)}/directory`, {
        data: {
          listed: true,
          blurb: 'A tagged public server for the directory check.',
          tags: ['gaming', 'voice'],
        },
      });
      assert.ok(listed.ok(), `directory list status: ${listed.status()}`);
      const listedBody = await listed.json();
      if (listedBody.guild && listedBody.guild.name) dirGuildName = listedBody.guild.name;
    } finally {
      await dirOwnerApi.dispose();
    }
    const guestApi = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
    try {
      const gaming = await guestApi.get('/servers?tag=gaming');
      assert.ok(gaming.ok(), 'tag filter page loads for a guest');
      const gamingHtml = await gaming.text();
      assert.ok(gamingHtml.includes(`/servers/${dirGuildId}`), 'tagged server is in its tag filter');
      assert.ok(gamingHtml.includes(`/app?join=${dirGuildId}`), 'directory card has a join link');
      const music = await guestApi.get('/servers?tag=music');
      assert.ok(!(await music.text()).includes(`/servers/${dirGuildId}`), 'server is hidden under another tag');
    } finally {
      await guestApi.dispose();
    }
    const dirJoiner = await attachPage(browser, base, dirJoinUser, 'directory');
    try {
      await dirJoiner.page.goto('/servers?tag=gaming');
      await dirJoiner.page.locator(`a[href="/servers/${dirGuildId}"]`).first().waitFor({ state: 'visible', timeout: 15000 });
      await dirJoiner.page.locator(`a[href="/servers/${dirGuildId}"]`).first().click();
      await dirJoiner.page.waitForURL((url) => url.pathname === `/servers/${dirGuildId}`, { timeout: 15000 });
      assert.ok((await dirJoiner.page.locator('body').textContent()).includes('A tagged public server'), 'server detail shows the blurb');
      await dirJoiner.page.locator(`a[href="/app?join=${dirGuildId}"]`).click();
      await dirJoiner.page.waitForURL((url) => url.pathname === '/app', { timeout: 15000 });
      await dirJoiner.page.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
      await waitGuildName(dirJoiner.page, dirGuildName);
      assert.ok(
        await until(async () => {
          const joined = await dirJoiner.page.evaluate(async (guildId) => {
            const response = await fetch('/api/bootstrap', { credentials: 'same-origin' });
            const data = await response.json();
            const guild = (data.guilds || []).find((entry) => entry.id === guildId);
            return Boolean(guild && (guild.role === 'member' || guild.role === 'owner' || (data.user && guild.ownerId === data.user.id)));
          }, dirGuildId);
          return joined;
        }),
        'join link adds the signed-in account to the listed server',
      );
      assert.deepEqual(dirJoiner.errors, [], `directory browser errors: ${dirJoiner.errors.join('; ')}`);
    } finally {
      await dirJoiner.context.close();
    }
    note('public directory filters by tag and the Join link joins a listed server');

    // Public pages for a guest, then the same root for a signed-in visitor.
    const publicApi = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
    try {
      const publicPages = [
        ['/', 'Chat and voice, <em>without the weight</em>.'],
        ['/about', 'Cove is a small, calm place to talk'],
        ['/faq', 'Is Cove free to use?'],
        ['/plans', 'Cove Plus'],
        ['/pricing', 'Cove Plus'],
        ['/support', 'How can we help?'],
        ['/donate', 'Give once. Keep Cove small.'],
        ['/contact', 'Contact the operator'],
        ['/rules', 'Community rules'],
        ['/terms', 'Terms of service'],
        ['/privacy', 'Privacy notice'],
        ['/status', 'Cove Status'],
        ['/discord-alternative', 'A free Discord alternative for small groups'],
        ['/download', 'Cove for Windows'],
        ['/import', 'Move a Discord server to Cove'],
        ['/bots', 'Bots for developers'],
        ['/bots/directory', 'Bot directory'],
        ['/servers', 'Public servers'],
      ];
      for (const [pathname, marker] of publicPages) {
        const response = await publicApi.get(pathname);
        assert.ok(response.ok(), `${pathname} returned ${response.status()}`);
        const html = await response.text();
        assert.ok(html.includes(marker), `${pathname} is missing ${marker}`);
        assert.ok(!html.includes('data-cove-app'), `${pathname} must not serve the app shell to guests`);
      }
    } finally {
      await publicApi.dispose();
    }
    note('all written public pages load for a guest with the expected copy');

    const guest = await attachPage(browser, base, null, 'guest');
    const guestPage = guest.page;
    try {
      await guestPage.goto('/');
      await guestPage.getByRole('heading', { level: 1 }).first().waitFor({ state: 'visible', timeout: 15000 });
      assert.equal(await guestPage.locator('[data-cove-app]').count(), 0, 'guest home is not the app shell');
      await guestPage.locator('a[href="/plans"]').first().click();
      await guestPage.waitForURL((url) => url.pathname === '/plans', { timeout: 15000 });
      await guestPage.getByText('Cove Plus', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
      await guestPage.goto('/support#donate');
      await guestPage.waitForURL((url) => url.pathname === '/donate', { timeout: 15000 });
      await guestPage.goto('/rules');
      await guestPage.getByRole('heading', { name: 'Community rules', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
      await guestPage.goto('/contact');
      const contactSend = guestPage.locator('#contact-send');
      assert.equal(await contactSend.isDisabled(), true, 'contact send starts disabled');
      await guestPage.locator('#contact-message').fill('short');
      assert.equal(await contactSend.isDisabled(), true, 'contact send needs at least ten characters');
      await guestPage.locator('#contact-message').fill('A real message from a guest with enough text.');
      assert.equal(await contactSend.isEnabled(), true, 'contact send enables for a full message');
      assert.deepEqual(guest.errors, [], `guest browser errors: ${guest.errors.join('; ')}`);
    } finally {
      await guest.context.close();
    }
    note('guest page navigation, support redirect and contact form checks work');

    await ownerPage.goto('/');
    await ownerPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
    await ownerPage.locator('[data-guild-name]').waitFor({ state: 'visible', timeout: 20000 });
    note('signed-in visitor gets the app at the root path');

    // Account settings on a disposable account, then delete that account.
    const accountUser = await registerUser(base, `acct_${suffix}`, 'Account Check');
    const account = await attachPage(browser, base, accountUser, 'account');
    const accountPage = account.page;
    try {
      await accountPage.goto('/contact');
      await accountPage.locator('.p-topic[data-topic="other"]').click();
      await accountPage.locator('#contact-message').fill('A private message from the account settings check.');
      await accountPage.locator('#contact-send').click();
      await accountPage
        .locator('#contact-status')
        .filter({ hasText: 'Message sent.' })
        .waitFor({ state: 'visible', timeout: 15000 });
      note('signed-in contact form sends a private message');

      await accountPage.goto('/app');
      await accountPage.locator('[data-cove-app]').waitFor({ state: 'visible', timeout: 20000 });
      assert.ok(
        await until(async () =>
          ((await accountPage.locator('[data-user-panel] .user-name').textContent()) || '').includes('Account Check'),
        ),
        'account user reaches the app with their profile loaded',
      );
      await accountPage.goto('/settings/account');
      const accountSettings = accountPage.locator('[data-settings-modal]');
      await accountSettings.waitFor({ state: 'visible', timeout: 15000 });
      assert.equal(
        await accountSettings.locator('[data-settings-tab="account"]').getAttribute('aria-pressed'),
        'true',
        'the account settings link opens the account tab',
      );
      const accountSection = accountSettings.locator('[data-settings-section="account"]');
      await accountSection.waitFor({ state: 'visible', timeout: 10000 });
      assert.ok(
        await until(async () =>
          ((await accountSection.locator('[data-settings-email-status]').textContent()) || '').includes(
            `${accountUser.username}@example.test`,
          ),
        ),
        'account tab shows the current verified email',
      );

      assert.ok(
        await until(async () =>
          ((await accountSection.locator('[data-settings-billing-status]').textContent()) || '').includes('Current plan'),
        ),
        'account tab loads the current plan',
      );
      await accountSettings.locator('[data-settings-tab="notifications"]').click();
      const notificationsSection = accountSettings.locator('[data-settings-section="notifications"]');
      await notificationsSection.waitFor({ state: 'visible', timeout: 10000 });
      const noticesButton = notificationsSection.locator('[data-settings-notices-toggle]');
      const noticesBefore = (await noticesButton.textContent()) || '';
      await noticesButton.click();
      assert.notEqual((await noticesButton.textContent()) || '', noticesBefore, 'desktop notices toggle changes state');
      await noticesButton.click();
      assert.equal((await notificationsSection.locator('[data-settings-sound]').count()), 11, 'sound list has all choices');
      await accountSettings.locator('[data-settings-tab="privacy"]').click();
      const privacySection = accountSettings.locator('[data-settings-section="privacy"]');
      await privacySection.waitFor({ state: 'visible', timeout: 10000 });
      await privacySection.locator('[data-settings-blocked]').filter({ hasText: 'Nobody is blocked.' }).waitFor({ state: 'visible', timeout: 10000 });
      await accountSettings.locator('[data-settings-tab="developer"]').click();
      const developerSection = accountSettings.locator('[data-settings-section="developer"]');
      await developerSection.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await developerSection.locator('a[href="/bots"]').count(), 1, 'developer tab links to bots');
      await accountSettings.locator('[data-settings-tab="legal"]').click();
      const legalSection = accountSettings.locator('[data-settings-section="legal"]');
      await legalSection.waitFor({ state: 'visible', timeout: 10000 });
      assert.ok((await legalSection.locator('a[href="/privacy"]').count()) >= 1, 'legal tab links to privacy');
      assert.ok((await legalSection.locator('a[href="/terms"]').count()) >= 1, 'legal tab links to terms');
      await accountSettings.locator('[data-settings-tab="account"]').click();
      await accountSection.waitFor({ state: 'visible', timeout: 10000 });
      note('account plan, notifications, privacy, developer and legal settings load');

      const nextEmail = `acct_new_${suffix}@example.test`;
      await accountSection.locator('[data-settings-email-form] input[name="email"]').fill(nextEmail);
      await accountSection.locator('[data-settings-email-form] input[name="password"]').fill(PASSWORD);
      await accountSection.locator('[data-settings-email-submit]').click();
      const emailNotice = accountSection.locator('[data-settings-email-notice]');
      await emailNotice.waitFor({ state: 'visible', timeout: 15000 });
      const noticeText = (await emailNotice.textContent()) || '';
      const debugCode = (noticeText.match(/\b(\d{6})\b/) || [])[1];
      assert.ok(debugCode, `email change notice has a test code: ${noticeText}`);
      await accountSection.locator('[data-settings-email-verify] input[name="code"]').fill(debugCode);
      await accountSection.locator('[data-settings-email-verify-submit]').click();
      await accountSettings
        .locator('[data-settings-alert]')
        .filter({ hasText: 'Email saved and verified.' })
        .waitFor({ state: 'visible', timeout: 15000 });
      assert.ok(
        await until(async () => {
          const status = (await accountSection.locator('[data-settings-email-status]').textContent()) || '';
          return status.includes(nextEmail) && status.includes('verified');
        }),
        'account tab shows the new verified email',
      );
      const verifiedMe = await accountPage.evaluate(async () => {
        const response = await fetch('/api/me', { credentials: 'same-origin' });
        return response.json();
      });
      assert.equal(verifiedMe.user.email, nextEmail, 'server stores the verified new email');
      note('account email change shows the test code and verifies the new address');

      await accountSection.locator('[data-settings-recovery-form] input[name="password"]').fill(PASSWORD);
      await accountSection.locator('[data-settings-recovery-submit]').click();
      await until(async () => (await accountSection.locator('[data-settings-recovery-codes] code').count()) >= 2);
      assert.match(
        (await accountSection.locator('[data-settings-recovery-status]').textContent()) || '',
        /unused recovery code/,
        'recovery status counts the new codes',
      );
      note('account recovery codes show their status and new values');

      await accountSection.locator('[data-settings-2fa-setup] input[name="password"]').fill(PASSWORD);
      await accountSection.locator('[data-settings-2fa-setup] button[type="submit"]').click();
      await accountSection.locator('[data-settings-2fa-enable]').waitFor({ state: 'visible', timeout: 15000 });
      assert.match(
        (await accountSection.locator('.settings-secret').textContent()) || '',
        /^[A-Z2-7]{16,}$/,
        'two-factor setup shows the authenticator secret',
      );
      await accountSection.locator('[data-settings-2fa-enable] button', { hasText: 'Cancel' }).click();
      await accountSection.locator('[data-settings-2fa-setup]').waitFor({ state: 'visible', timeout: 10000 });
      note('two-factor setup shows its secret and can be cancelled');

      await accountSection.locator('[data-settings-password] input[name="currentPassword"]').fill(PASSWORD);
      await accountSection.locator('[data-settings-password] input[name="newPassword"]').fill('Different-pass-2026');
      await accountSection.locator('[data-settings-password] input[name="confirmPassword"]').fill('Mismatch-pass-2026');
      await accountSection.locator('[data-settings-password-submit]').click();
      await accountSettings
        .locator('[data-settings-alert]')
        .filter({ hasText: 'The two new passwords are different.' })
        .waitFor({ state: 'visible', timeout: 10000 });
      await accountSection.locator('[data-settings-password] input[name="currentPassword"]').fill('');
      await accountSection.locator('[data-settings-password] input[name="newPassword"]').fill('');
      await accountSection.locator('[data-settings-password] input[name="confirmPassword"]').fill('');
      note('password form rejects two different new passwords');

      await accountSettings.locator('[data-close-settings]').click();
      await accountSettings.waitFor({ state: 'hidden', timeout: 10000 });
      const secondDevice = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
      try {
        const login = await secondDevice.post('/api/auth/login', {
          data: { username: accountUser.username, password: PASSWORD },
        });
        assert.ok(login.ok(), `second device login status: ${login.status()}`);
      } finally {
        await secondDevice.dispose();
      }
      await accountPage.locator('[data-open-settings]').click();
      await accountSettings.waitFor({ state: 'visible', timeout: 10000 });
      await accountSettings.locator('[data-settings-tab="devices"]').click();
      const devicesSection = accountSettings.locator('[data-settings-section="devices"]');
      await devicesSection.waitFor({ state: 'visible', timeout: 10000 });
      assert.ok(
        await until(async () => (await devicesSection.locator('.settings-device').count()) >= 2),
        'devices tab lists both signed-in sessions',
      );
      assert.match(
        (await devicesSection.locator('[data-settings-devices]').textContent()) || '',
        /This device/,
        'devices tab marks the current session',
      );
      await devicesSection.locator('[data-settings-revoke-others]').waitFor({ state: 'visible', timeout: 10000 });
      accountPage.once('dialog', (dialog) => dialog.accept());
      await devicesSection.locator('[data-settings-revoke-others]').click();
      await accountSettings
        .locator('[data-settings-alert]')
        .filter({ hasText: 'Signed out 1 other device.' })
        .waitFor({ state: 'visible', timeout: 15000 });
      await until(async () => (await devicesSection.locator('.settings-device').count()) === 1);
      assert.equal(await devicesSection.locator('[data-settings-revoke-others]').isHidden(), true, 'no other sessions remain');
      note('devices tab lists sessions and signs out the other device');

      await accountSettings.locator('[data-settings-tab="appearance"]').click();
      const appearanceSection = accountSettings.locator('[data-settings-section="appearance"]');
      await appearanceSection.waitFor({ state: 'visible', timeout: 10000 });
      await appearanceSection.locator('[data-settings-background-file]').setInputFiles(picture);
      await accountSettings
        .locator('[data-settings-alert]')
        .filter({ hasText: 'Background saved to your account.' })
        .waitFor({ state: 'visible', timeout: 20000 });
      assert.equal(await accountPage.locator('body').evaluate((node) => node.classList.contains('cove-has-background')), true, 'uploaded background is applied');
      await appearanceSection.locator('[data-settings-background-dim]').evaluate((node) => {
        node.value = '50';
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await accountSettings
        .locator('[data-settings-alert]')
        .filter({ hasText: 'Background dim saved.' })
        .waitFor({ state: 'visible', timeout: 15000 });
      await appearanceSection.locator('[data-settings-background-remove]').click();
      await accountSettings
        .locator('[data-settings-alert]')
        .filter({ hasText: 'Background removed.' })
        .waitFor({ state: 'visible', timeout: 15000 });
      assert.equal(await accountPage.locator('body').evaluate((node) => node.classList.contains('cove-has-background')), false, 'removed background is cleared');
      note('appearance tab uploads, dims and removes a background picture');

      // A new account owns a starter server. Delete it before testing the
      // account deletion form, which refuses an owner.
      const starterApi = await request.newContext({ baseURL: base, storageState: accountUser.state });
      try {
        const bootResponse = await starterApi.get('/api/bootstrap');
        const boot = await bootResponse.json();
        const ownedGuilds = (boot.guilds || []).filter(
          (guild) => guild.role === 'owner' || (boot.user && guild.ownerId === boot.user.id),
        );
        assert.ok(ownedGuilds.length >= 1, 'new account starts with an owned server');
        for (const guild of ownedGuilds) {
          const removed = await starterApi.delete(`/api/guilds/${guild.id}`);
          assert.ok(removed.ok(), `starter server delete status: ${removed.status()}`);
        }
      } finally {
        await starterApi.dispose();
      }
      if (await accountSettings.isHidden()) {
        await accountPage.locator('[data-open-settings]').click();
        await accountSettings.waitFor({ state: 'visible', timeout: 10000 });
      }
      await accountSettings.locator('[data-settings-tab="data"]').click();
      const dataSection = accountSettings.locator('[data-settings-section="data"]');
      await dataSection.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await dataSection.locator('a[href="/api/account/export"]').count(), 1, 'data tab links to account export');
      const accountState = await account.context.storageState();
      await dataSection.locator('[data-settings-delete-toggle]').click();
      const deleteSubmit = dataSection.locator('[data-settings-delete-submit]');
      assert.equal(await deleteSubmit.isDisabled(), true, 'delete stays disabled until confirmed');
      await dataSection.locator('[data-settings-delete-password]').fill(PASSWORD);
      await dataSection.locator('[data-settings-delete-confirm]').fill('DELETE');
      assert.equal(await deleteSubmit.isEnabled(), true, 'delete enables with password and DELETE');
      await deleteSubmit.click();
      await accountPage.waitForURL((url) => url.pathname === '/login', { timeout: 15000 });
      const deletedApi = await request.newContext({ baseURL: base, storageState: accountState });
      try {
        const gone = await deletedApi.get('/api/me');
        assert.equal(gone.status(), 401, 'deleted account session is gone');
      } finally {
        await deletedApi.dispose();
      }
      note('data tab links to export and deletes the account after confirmation');

      assert.deepEqual(account.errors, [], `account browser errors: ${account.errors.join('; ')}`);
    } finally {
      await account.context.close();
    }

    // Operator inbox: gated APIs, reports, contact messages, directory,
    // server takedown, people suspension and the audit log and numbers tabs.
    // Reuse finished test accounts to stay under the per-IP signup limit:
    // dirJoinUser becomes the operator, and dirOwner is the target account.
    const operatorUser = dirJoinUser;
    const adminTarget = dirOwner;
    const operatorDb = new pg.Client({ connectionString: database.testUrl });
    await operatorDb.connect();
    try {
      await operatorDb.query('UPDATE users SET username = $1 WHERE username = $2', [
        operatorUsername,
        operatorUser.username,
      ]);
    } finally {
      await operatorDb.end().catch(() => undefined);
    }
    operatorUser.username = operatorUsername;
    const targetApi = await request.newContext({ baseURL: base, storageState: adminTarget.state });
    let targetId = '';
    try {
      const bootResponse = await targetApi.get('/api/bootstrap');
      const boot = await bootResponse.json();
      targetId = boot.user && boot.user.id ? boot.user.id : '';
      assert.ok(targetId, 'operator target account has an id');
    } finally {
      await targetApi.dispose();
    }
    const adminGuestApi = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
    try {
      const anonymous = await adminGuestApi.get('/api/admin/audit');
      assert.equal(anonymous.status(), 401, 'anonymous visitor cannot read the operator audit log');
    } finally {
      await adminGuestApi.dispose();
    }
    const notOperatorApi = await request.newContext({ baseURL: base, storageState: adminTarget.state });
    try {
      const denied = await notOperatorApi.get('/api/admin/audit');
      assert.equal(denied.status(), 403, 'a normal account cannot read the operator audit log');
    } finally {
      await notOperatorApi.dispose();
    }
    const ownerApi = await request.newContext({ baseURL: base, storageState: ownerUser.state });
    try {
      const contact = await ownerApi.post('/api/contact', {
        data: { topic: 'other', message: 'Operator page check message.' },
      });
      assert.ok(contact.ok(), `operator test contact status: ${contact.status()}`);
    } finally {
      await ownerApi.dispose();
    }
    const reporterApi = await request.newContext({ baseURL: base, storageState: memberUser.state });
    try {
      const report = await reporterApi.post('/api/reports', {
        data: { userId: targetId, reason: 'spam', note: 'Operator page test report' },
      });
      assert.ok(report.ok(), `operator test report status: ${report.status()}`);
    } finally {
      await reporterApi.dispose();
    }
    const admin = await attachPage(browser, base, operatorUser, 'admin');
    const adminPage = admin.page;
    try {
      await adminPage.goto('/admin');
      await adminPage.locator('[data-admin-page]').waitFor({ state: 'visible', timeout: 15000 });
      const reportsPanel = adminPage.locator('[data-admin-panel="reports"]');
      await reportsPanel.locator('.admin-card').filter({ hasText: 'Operator page test report' }).waitFor({ state: 'visible', timeout: 15000 });
      const reportCard = reportsPanel.locator('.admin-card').filter({ hasText: 'Operator page test report' }).first();
      await reportCard.getByRole('button', { name: 'Mark handled' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'Report marked handled.' }).waitFor({ state: 'visible', timeout: 10000 });
      await reportCard.locator('textarea').fill('Checked by the operator.');
      await reportCard.getByRole('button', { name: 'Save note' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'Private note saved.' }).waitFor({ state: 'visible', timeout: 10000 });

      await adminPage.locator('[data-admin-tab="contact"]').click();
      const contactPanel = adminPage.locator('[data-admin-panel="contact"]');
      const contactCard = contactPanel.locator('.admin-card').filter({ hasText: 'Operator page check message.' }).first();
      await contactCard.waitFor({ state: 'visible', timeout: 15000 });
      await contactCard.getByRole('button', { name: 'Mark handled' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'Message marked handled.' }).waitFor({ state: 'visible', timeout: 10000 });
      await contactCard.getByRole('button', { name: 'Mark as new' }).waitFor({ state: 'visible', timeout: 10000 });

      await adminPage.locator('[data-admin-tab="servers"]').click();
      const serversPanel = adminPage.locator('[data-admin-panel="servers"]');
      const directoryCard = serversPanel.locator('.admin-card').filter({ hasText: dirGuildName }).first();
      await directoryCard.waitFor({ state: 'visible', timeout: 15000 });
      await directoryCard.getByRole('button', { name: 'Remove from list' }).click();
      await directoryCard.locator('.admin-badge').filter({ hasText: 'Blocked' }).waitFor({ state: 'visible', timeout: 10000 });
      await directoryCard.getByRole('button', { name: 'Allow to list again' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'can be listed again' }).waitFor({ state: 'visible', timeout: 10000 });
      await serversPanel.locator('#operator-server-search').fill(dirGuildName);
      await serversPanel.getByRole('button', { name: 'Search servers' }).click();
      const serverResult = serversPanel.locator('.admin-card.admin-card-danger').filter({ hasText: dirGuildName }).first();
      await serverResult.waitFor({ state: 'visible', timeout: 15000 });
      await serverResult.getByRole('button', { name: 'Take down server' }).click();
      await serverResult.locator('input.admin-input').fill('Operator page check takedown');
      adminPage.once('dialog', (dialog) => dialog.accept());
      await serverResult.getByRole('button', { name: 'Confirm takedown' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'was taken down' }).waitFor({ state: 'visible', timeout: 15000 });
      await serverResult.waitFor({ state: 'detached', timeout: 10000 });

      await adminPage.locator('[data-admin-tab="people"]').click();
      const peoplePanel = adminPage.locator('[data-admin-panel="people"]');
      await peoplePanel.locator('#operator-people-search').fill(adminTarget.username);
      await peoplePanel.getByRole('button', { name: 'Find people' }).click();
      const personCard = peoplePanel.locator('.admin-card').filter({ hasText: '@' + adminTarget.username }).first();
      await personCard.waitFor({ state: 'visible', timeout: 15000 });
      await personCard.getByRole('button', { name: 'Suspend' }).click();
      await personCard.locator('input.admin-input').fill('Operator page check suspension');
      await personCard.getByRole('button', { name: 'Confirm suspension' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'is suspended and signed out' }).waitFor({ state: 'visible', timeout: 15000 });
      await personCard.locator('.admin-badge').filter({ hasText: 'Suspended' }).waitFor({ state: 'visible', timeout: 10000 });
      await personCard.getByRole('button', { name: 'Clear suspension' }).click();
      await adminPage.locator('[data-admin-alert]').filter({ hasText: 'can sign in again' }).waitFor({ state: 'visible', timeout: 15000 });
      await personCard.getByRole('button', { name: 'Suspend' }).waitFor({ state: 'visible', timeout: 10000 });

      await adminPage.locator('[data-admin-tab="audit"]').click();
      const auditPanel = adminPage.locator('[data-admin-panel="audit"]');
      await auditPanel.locator('.admin-card').filter({ hasText: 'Suspended account' }).first().waitFor({ state: 'visible', timeout: 15000 });
      await auditPanel.locator('.admin-card').filter({ hasText: 'Took down server' }).first().waitFor({ state: 'visible', timeout: 10000 });
      await adminPage.locator('[data-admin-tab="numbers"]').click();
      const numbersPanel = adminPage.locator('[data-admin-panel="numbers"]');
      await numbersPanel.locator('table.admin-table').waitFor({ state: 'visible', timeout: 15000 });
      assert.ok((await numbersPanel.textContent()).includes('Day (UTC)'), 'numbers tab shows the day table');
      assert.deepEqual(admin.errors, [], `operator browser errors: ${admin.errors.join('; ')}`);
    } finally {
      await admin.context.close();
    }
    note('operator page gates access and handles reports, contact, directory, takedown, people, audit and numbers');

    assert.deepEqual(owner.errors, [], `owner browser errors: ${owner.errors.join('; ')}`);
    assert.deepEqual(member.errors, [], `member browser errors: ${member.errors.join('; ')}`);
    note('no browser page errors in any session');
    console.log(`rust web chat check passed (${checks} checks)`);
  } finally {
    if (owner?.context) await owner.context.close().catch(() => undefined);
    if (member?.context) await member.context.close().catch(() => undefined);
    if (restricted?.context) await restricted.context.close().catch(() => undefined);
    if (newcomer?.context) await newcomer.context.close().catch(() => undefined);
    if (gate?.context) await gate.context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    await stopAll(server, database);
  }
}

async function waitingForText(page, messageText, selector, expected) {
  const message = page.locator('.message').filter({ hasText: messageText }).first();
  const ok = await until(async () => {
    const node = message.locator(selector).first();
    if (!(await node.count())) return false;
    return String(await node.textContent()).includes(expected);
  }, 15000);
  assert.ok(ok, `${selector} on message "${messageText}" never showed "${expected}"`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
