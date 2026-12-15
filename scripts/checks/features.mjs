// End-to-end feature checks against a throwaway server and database.
//
//   npm run check:features
//
// The test makes its own database on the configured Postgres, starts the real
// server on a free port, and removes the database afterwards. A remote database
// needs COVE_FEATURE_TEST=1, so a stray .env cannot change production by
// accident.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { WebSocket } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASE_URL = String(process.env.DATABASE_URL ?? '').trim();
const LOCAL = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(BASE_URL);
const ALLOWED = Boolean(BASE_URL) && (LOCAL || process.env.COVE_FEATURE_TEST === '1');
const SKIP = !BASE_URL
  ? 'Set DATABASE_URL to a disposable Postgres.'
  : 'DATABASE_URL is not local. Set COVE_FEATURE_TEST=1 to allow this test.';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function adminClient(url) {
  const ssl = /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(url)
    ? { rejectUnauthorized: true }
    : undefined;
  return new pg.Client({ connectionString: url, ssl });
}

async function apiFetch(base, pathname, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  const fresh = (response.headers.getSetCookie?.() ?? []).map((value) => value.split(';')[0]);
  return { status: response.status, data, cookie: fresh.join('; ') || cookie };
}

async function upload(base, cookie, { name, mime, bytes }) {
  const query = new URLSearchParams({ kind: 'file', name });
  const response = await fetch(`${base}/api/media?${query}`, {
    method: 'POST',
    headers: { 'content-type': mime, ...(cookie ? { cookie } : {}) },
    body: bytes,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  assert.equal(response.status, 201, `upload: ${JSON.stringify(data)}`);
  return data.media.id;
}

async function login(base, username, password) {
  const result = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(result.status, 200, `login ${username}: ${JSON.stringify(result.data)}`);
  assert.ok(result.cookie, 'login sets a session cookie');
  return result.cookie;
}

/* A stand-in for Discord: the real import code reads these routes and the
 * pictures from one local server, so the emoji path is tested end to end
 * without a bot token or the internet. */
const DISCORD_GOOD_TOKEN = 'mock-bot-token-abcdefghijklmnop';
const DISCORD_BAD_TOKEN = 'bad-bot-token-abcdefghijklmnop';
const MOCK_GUILD_ID = '123456789012345678';
const MOCK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const MOCK_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

function startDiscordMock() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // The API needs the bot header; the CDN pictures are public, as at Discord.
    if (
      url.pathname.startsWith('/guilds/') &&
      req.headers.authorization !== `Bot ${DISCORD_GOOD_TOKEN}`
    ) {
      return json(401, { message: '401: Unauthorized', code: 0 });
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}`) {
      return json(200, { id: MOCK_GUILD_ID, name: 'Mock Discord', icon: null });
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}/channels`) {
      return json(200, [{ id: '333333333333333333', type: 0, name: 'general', position: 0 }]);
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}/roles`) {
      return json(200, [{ id: MOCK_GUILD_ID, name: '@everyone', color: 0, position: 0 }]);
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}/emojis`) {
      return json(200, [
        { id: '111111111111111111', name: 'party parrot', animated: false },
        { id: '222222222222222222', name: 'party wave', animated: true },
      ]);
    }
    const media = /^\/emojis\/(\d{17,20})\.(png|gif)$/.exec(url.pathname);
    if (media) {
      const bytes = media[2] === 'gif' ? MOCK_GIF : MOCK_PNG;
      res.writeHead(200, {
        'content-type': `image/${media[2]}`,
        'content-length': bytes.length,
      });
      res.end(bytes);
      return;
    }
    json(404, { message: '404: Not Found', code: 0 });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function runTest(t) {
  const discordMock = await startDiscordMock();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dbName = `cove_features_${process.pid}`;
  const testUrl = new URL(BASE_URL);
  testUrl.pathname = `/${dbName}`;
  const admin = adminClient(BASE_URL);
  let child = null;
  let db = null;

  t.after(async () => {
    if (child) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(1200)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (db) await db.closeDb().catch(() => undefined);
    await discordMock.close().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);

  process.env.DATABASE_URL = testUrl.toString();
  db = await import('../../server/db.mjs');
  await db.initDb();
  const { hashPassword } = await import('../../server/auth.mjs');

  const now = Date.now();
  const ownerId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const password = 'cove-test-123';
  for (const [id, username, name] of [
    [ownerId, 'feature_owner', 'Feature Owner'],
    [memberId, 'feature_member', 'Feature Member'],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#3ee0bb', '1000', 'online', $5)`,
      [id, username, name, hashPassword(password), now],
    );
  }

  let logs = '';
  child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: testUrl.toString(),
      COVE_PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      COVE_PERM_CACHE_MS: '0',
      SITE_ORIGIN: base,
      OPERATOR_USERNAME: 'feature_owner',
      COVE_ANALYTICS: 'on',
      COVE_RING_TIMEOUT_MS: '1500',
      DISCORD_API_BASE: discordMock.url,
      DISCORD_MEDIA_BASE: discordMock.url,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    logs += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });

  let ready = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/config`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* still starting */
    }
    await sleep(100);
  }
  assert.ok(ready, `the test server did not start:\n${logs}`);

  const owner = await login(base, 'feature_owner', password);
  const member = await login(base, 'feature_member', password);
  const freshBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(freshBoot.data.user.hasSentMessage, false, 'a fresh account has sent nothing yet');
  assert.equal(freshBoot.data.user.hasInvited, false, 'a fresh account has shared no invite yet');

  // A paid checkout needs a real tick on the plan terms. The server checks it
  // before Stripe, so no Stripe key is needed to prove the guard.
  const noTerms = await apiFetch(base, '/api/billing/checkout', {
    method: 'POST',
    cookie: owner,
    body: { plan: 'plus' },
  });
  assert.equal(noTerms.status, 400, `checkout without terms: ${JSON.stringify(noTerms.data)}`);

  // Hiding Get started follows the account, not only one browser.
  const dismissed = await apiFetch(base, '/api/me/onboarding/dismiss', {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.data));
  const dismissedBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.equal(dismissedBoot.data.user.onboardingDismissed, true);

  // A Discord-style custom status follows the account and can be changed one
  // half at a time, then cleared.
  const statusSet = await apiFetch(base, '/api/me', {
    method: 'PATCH',
    cookie: owner,
    body: { customStatusText: '  Building Cove  ', customStatusEmoji: '🛠️' },
  });
  assert.equal(statusSet.status, 200, `set custom status: ${JSON.stringify(statusSet.data)}`);
  assert.deepEqual(statusSet.data.user.customStatus, { text: 'Building Cove', emoji: '🛠️' });
  const statusTextOnly = await apiFetch(base, '/api/me', {
    method: 'PATCH',
    cookie: owner,
    body: { customStatusText: 'Still building' },
  });
  assert.deepEqual(statusTextOnly.data.user.customStatus, {
    text: 'Still building',
    emoji: '🛠️',
  });
  const statusBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.deepEqual(statusBoot.data.user.customStatus, {
    text: 'Still building',
    emoji: '🛠️',
  });
  const statusCleared = await apiFetch(base, '/api/me', {
    method: 'PATCH',
    cookie: owner,
    body: { customStatusText: '', customStatusEmoji: '' },
  });
  assert.equal(statusCleared.data.user.customStatus, null, 'an empty status clears it');

  // Account deletion must stop a paid plan before the row goes away.
  const stripeSeen = [];
  const fakeStripe = http.createServer((req, res) => {
    stripeSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (String(req.url).includes('sub_fail')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fake failure' } }));
      return;
    }
    if (String(req.url).includes('sub_gone')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no such subscription' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'sub_test', status: 'canceled' }));
  });
  await new Promise((resolve) => fakeStripe.listen(0, '127.0.0.1', resolve));
  const stripePort = fakeStripe.address().port;
  const oldStripeApi = process.env.STRIPE_API;
  const oldStripeBase = process.env.STRIPE_API_BASE;
  process.env.STRIPE_API = 'sk_test_fake';
  process.env.STRIPE_API_BASE = `http://127.0.0.1:${stripePort}`;
  try {
    const { cancelSubscriptionNow } = await import('../../server/billing.mjs');
    await cancelSubscriptionNow('sub_test');
    assert.equal(stripeSeen[0].method, 'DELETE');
    assert.equal(stripeSeen[0].url, '/v1/subscriptions/sub_test');
    assert.equal(stripeSeen[0].auth, 'Bearer sk_test_fake');
    await cancelSubscriptionNow('sub_gone');
    await assert.rejects(() => cancelSubscriptionNow('sub_fail'), /fake failure/);
  } finally {
    await new Promise((resolve) => fakeStripe.close(resolve));
    if (oldStripeApi === undefined) delete process.env.STRIPE_API;
    else process.env.STRIPE_API = oldStripeApi;
    if (oldStripeBase === undefined) delete process.env.STRIPE_API_BASE;
    else process.env.STRIPE_API_BASE = oldStripeBase;
  }

  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Feature Test', iconColor: '#3ee0bb' },
  });
  assert.ok([200, 201].includes(created.status), `create guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const welcome = guild.channels.find((channel) => channel.name === 'welcome');
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(welcome, 'a new server has #welcome');
  assert.ok(general, 'a new server has #general');
  assert.equal(guild.welcomeChannelId, welcome.id, 'the new server sends joins to #welcome');
  assert.equal(guild.welcomeMessage, '', 'the new server uses the default join words');
  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await apiFetch(base, `/api/guilds/${guild.id}/settings`, { cookie: owner });
    invite = settings.data.invites?.[0]?.code;
  }
  assert.ok(invite, 'the new server has an invite code');
  assert.match(invite, /^[a-f0-9]{16}$/, 'new invite codes carry 64 bits of entropy');

  // Making a server creates an invite. That alone must not tick the checklist.
  const ownerBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.equal(ownerBoot.data.user.hasInvited, false, 'the automatic invite does not count');
  const shared = await apiFetch(base, '/api/invites/shared', { method: 'POST', cookie: owner });
  assert.equal(shared.status, 200, `share invite: ${JSON.stringify(shared.data)}`);
  const sharedBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.equal(sharedBoot.data.user.hasInvited, true, 'copying or sharing a link ticks the step');

  const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: member });
  assert.equal(joined.status, 200, `join: ${JSON.stringify(joined.data)}`);

  const memberBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(memberBoot.data.user.id, memberId);
  assert.equal(
    memberBoot.data.user.hasSentMessage,
    true,
    'bootstrap knows about a sent message before channel history loads',
  );

  const welcomePage = await apiFetch(base, `/api/channels/${welcome.id}/messages`, {
    cookie: member,
  });
  const greeting = welcomePage.data.messages.filter((row) => row.authorId === memberId);
  assert.equal(greeting.length, 1, 'one welcome message');
  assert.match(greeting[0].content, /joined the server/);
  assert.equal(welcomePage.data.canSend, true);

  const again = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: member });
  assert.equal(again.status, 200);
  const welcomeAgain = await apiFetch(base, `/api/channels/${welcome.id}/messages`, {
    cookie: member,
  });
  assert.equal(
    welcomeAgain.data.messages.filter((row) => row.content.includes('joined the server')).length,
    1,
    'joining again does not post a second welcome message',
  );

  // A new member of a public server cannot fill a channel in one second. The
  // pause ends when the membership is fifteen minutes old.
  const raidChannel = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'raid-test', type: 'text' },
  });
  assert.equal(raidChannel.status, 201, `raid channel: ${JSON.stringify(raidChannel.data)}`);
  const raidChannelId = raidChannel.data.channel.id;
  await db.run('UPDATE guilds SET listed = true WHERE id = $1', [guild.id]);
  const firstRaidMessage = await apiFetch(base, `/api/channels/${raidChannelId}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'first' },
  });
  const secondRaidMessage = await apiFetch(base, `/api/channels/${raidChannelId}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'second' },
  });
  assert.equal(firstRaidMessage.status, 201, JSON.stringify(firstRaidMessage.data));
  assert.equal(secondRaidMessage.status, 429, JSON.stringify(secondRaidMessage.data));
  assert.match(String(secondRaidMessage.data.error), /New members/);
  await db.run(
    'UPDATE guild_members SET joined_at = $1 WHERE guild_id = $2 AND user_id = $3',
    [Date.now() - 16 * 60_000, guild.id, memberId],
  );
  await db.run('UPDATE guilds SET listed = false WHERE id = $1', [guild.id]);
  const removedRaidChannel = await apiFetch(base, `/api/channels/${raidChannelId}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.ok([200, 204].includes(removedRaidChannel.status), 'the raid channel is removed');

  const changedWelcome = await apiFetch(base, `/api/guilds/${guild.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { welcomeChannelId: general.id, welcomeMessage: 'Welcome. Say hi!' },
  });
  assert.equal(changedWelcome.status, 200, `welcome settings: ${JSON.stringify(changedWelcome.data)}`);
  assert.equal(changedWelcome.data.guild.welcomeChannelId, general.id);
  assert.equal(changedWelcome.data.guild.welcomeMessage, 'Welcome. Say hi!');

  const limited = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
    method: 'POST',
    cookie: owner,
    body: { maxUses: 1, expiresInHours: 1 },
  });
  assert.equal(limited.status, 201, `limited invite: ${JSON.stringify(limited.data)}`);
  const limitedCode = limited.data.invite.code;
  assert.equal(limited.data.invite.maxUses, 1);
  await db.run('UPDATE invites SET expires_at = $1 WHERE code = $2', [Date.now() - 1, limitedCode]);
  const expired = await apiFetch(base, `/api/invites/${limitedCode}`, { cookie: member });
  assert.equal(expired.status, 404, 'an expired invite is refused');

  const categoryResult = await apiFetch(base, `/api/guilds/${guild.id}/categories`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Info' },
  });
  assert.equal(categoryResult.status, 201, `category: ${JSON.stringify(categoryResult.data)}`);
  const guideResult = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'guide', type: 'text', categoryId: categoryResult.data.category.id },
  });
  assert.equal(guideResult.status, 201, `category channel: ${JSON.stringify(guideResult.data)}`);
  const layoutRole = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Layout Role', color: '#3ee0bb', permissions: [] },
  });
  assert.equal(layoutRole.status, 201, `layout role: ${JSON.stringify(layoutRole.data)}`);

  const savedTemplate = await apiFetch(base, `/api/guilds/${guild.id}/template`, {
    method: 'POST',
    cookie: owner,
    body: {},
  });
  assert.equal(savedTemplate.status, 201, `save template: ${JSON.stringify(savedTemplate.data)}`);
  const fromTemplate = await apiFetch(base, `/api/templates/${savedTemplate.data.template.id}/apply`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(fromTemplate.status, 201, `apply template: ${JSON.stringify(fromTemplate.data)}`);
  const templateWelcome = fromTemplate.data.guild.channels.find((channel) => channel.name === 'welcome');
  assert.ok(templateWelcome, 'the template keeps #welcome');
  assert.equal(fromTemplate.data.guild.welcomeChannelId, templateWelcome.id);
  const templateGuide = fromTemplate.data.guild.channels.find((channel) => channel.name === 'guide');
  assert.equal(templateGuide.categoryId, fromTemplate.data.guild.categories[0].id);
  assert.equal(templateWelcome.categoryId ?? null, null, 'an uncategorized channel stays uncategorized');
  assert.ok(
    fromTemplate.data.guild.roles.some((entry) => entry.name === 'Layout Role'),
    'a made role keeps its name',
  );

  const roleResult = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Test Role', color: '#ff7a8a', permissions: [] },
  });
  assert.ok([200, 201].includes(roleResult.status), `create role: ${JSON.stringify(roleResult.data)}`);
  const role = roleResult.data.role;

  // The owner sets the member-list order. A short list is refused, and the
  // saved order comes back highest first.
  const rolesBefore = await apiFetch(base, `/api/guilds/${guild.id}/roles`, { cookie: owner });
  const madeRoles = (rows) =>
    rows.filter((entry) => !['owner', 'admin', 'member'].includes(entry.id));
  const wantedOrder = madeRoles(rolesBefore.data.roles).map((entry) => entry.id).reverse();
  assert.ok(wantedOrder.length >= 2, 'the order test needs two made roles');
  const shortOrder = await apiFetch(base, `/api/guilds/${guild.id}/roles/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: wantedOrder.slice(1) },
  });
  assert.equal(shortOrder.status, 400, 'a short role order is refused');
  const savedOrder = await apiFetch(base, `/api/guilds/${guild.id}/roles/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: wantedOrder },
  });
  assert.equal(savedOrder.status, 200, `save role order: ${JSON.stringify(savedOrder.data)}`);
  const rolesAfter = await apiFetch(base, `/api/guilds/${guild.id}/roles`, { cookie: owner });
  assert.deepEqual(
    madeRoles(rolesAfter.data.roles).map((entry) => entry.id),
    wantedOrder,
    'the list shows the saved role order',
  );

  // "Show separately" is saved per role. A new role is compact by default.
  const shownRole = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Shown Role', color: '#7c9cff', permissions: [], hoist: true },
  });
  assert.equal(shownRole.status, 201, `shown role: ${JSON.stringify(shownRole.data)}`);
  assert.equal(shownRole.data.role.hoist, true, 'the switch is saved when the role is made');
  const quietRole = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Quiet Role', color: '#9aa4b2', permissions: [] },
  });
  assert.equal(quietRole.status, 201);
  assert.equal(quietRole.data.role.hoist, false, 'a role without the switch makes no group');
  const switchedOff = await apiFetch(
    base,
    `/api/guilds/${guild.id}/roles/${shownRole.data.role.id}`,
    { method: 'PATCH', cookie: owner, body: { hoist: false } },
  );
  assert.equal(switchedOff.status, 200, `switch off: ${JSON.stringify(switchedOff.data)}`);
  assert.equal(switchedOff.data.role.hoist, false, 'the switch can be turned off');

  const parent = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'React for Test Role', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(parent.status), `post: ${JSON.stringify(parent.data)}`);
  const target = parent.data.message;

  const configured = await apiFetch(base, `/api/messages/${target.id}/reaction-roles`, {
    method: 'PUT',
    cookie: owner,
    body: { emoji: '✅', roleId: role.id },
  });
  assert.equal(configured.status, 200, `configure: ${JSON.stringify(configured.data)}`);

  const listed = await apiFetch(base, `/api/channels/${general.id}/reaction-roles`, {
    cookie: member,
  });
  assert.equal(listed.data.roles.length, 1);
  assert.equal(listed.data.roles[0].roleName, 'Test Role');

  const reacted = await apiFetch(base, `/api/messages/${target.id}/reactions`, {
    method: 'POST',
    cookie: member,
    body: { emoji: '✅' },
  });
  assert.equal(reacted.status, 200, `react: ${JSON.stringify(reacted.data)}`);
  assert.equal(reacted.data.role?.name, 'Test Role');
  assert.equal(reacted.data.granted, true);

  let boot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  let guildNow = boot.data.guilds.find((entry) => entry.id === guild.id);
  assert.ok(
    guildNow.members.find((entry) => entry.id === memberId)?.roleIds.includes(role.id),
    'the reaction granted the role',
  );

  const unreacted = await apiFetch(base, `/api/messages/${target.id}/reactions`, {
    method: 'POST',
    cookie: member,
    body: { emoji: '✅' },
  });
  assert.equal(unreacted.data.granted, false);
  boot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  guildNow = boot.data.guilds.find((entry) => entry.id === guild.id);
  assert.ok(
    !guildNow.members.find((entry) => entry.id === memberId)?.roleIds.includes(role.id),
    'removing the reaction takes the role back',
  );

  // A reply count and a pin flag come from the same read now. Check both.
  const firstReply = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: {
      content: 'A reply under the parent.',
      id: crypto.randomUUID(),
      replyTo: target.id,
    },
  });
  assert.ok([200, 201].includes(firstReply.status), `reply: ${JSON.stringify(firstReply.data)}`);
  const pinned = await apiFetch(base, `/api/messages/${target.id}/pin`, {
    method: 'PUT',
    cookie: owner,
  });
  assert.equal(pinned.status, 200, `pin: ${JSON.stringify(pinned.data)}`);

  const generalPage = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  const parentRow = generalPage.data.messages.find((row) => row.id === target.id);
  assert.equal(parentRow.replyCount, 1);
  assert.equal(parentRow.pinned, true);
  const replyRow = generalPage.data.messages.find((row) => row.replyTo?.id === target.id);
  assert.ok(replyRow, 'the reply quotes its parent');
  assert.equal(replyRow.pinned, false, 'a reply is not pinned just because its parent is');
  assert.equal(replyRow.replyCount, 0);

  const removedConfig = await apiFetch(
    base,
    `/api/messages/${target.id}/reaction-roles/${encodeURIComponent('✅')}`,
    { method: 'DELETE', cookie: owner },
  );
  assert.equal(removedConfig.status, 200, `remove config: ${JSON.stringify(removedConfig.data)}`);
  const listedAfter = await apiFetch(base, `/api/channels/${general.id}/reaction-roles`, {
    cookie: member,
  });
  assert.equal(listedAfter.data.roles.length, 0);

  await db.run(
    "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
    [crypto.randomUUID(), ownerId, memberId, now],
  );
  const hangout = await apiFetch(base, '/api/hangouts', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Friday Hangout', memberIds: [memberId] },
  });
  assert.equal(hangout.status, 201, `hangout: ${JSON.stringify(hangout.data)}`);
  assert.equal(hangout.data.hangout.members.length, 2, 'owner and member are in the hangout');
  const hangoutId = hangout.data.hangout.id;
  const hangoutMessage = await apiFetch(base, `/api/hangouts/${hangoutId}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Hello from the hangout.' },
  });
  assert.equal(hangoutMessage.status, 201, `hangout message: ${JSON.stringify(hangoutMessage.data)}`);
  const hangoutList = await apiFetch(base, '/api/hangouts', { cookie: member });
  assert.ok(
    hangoutList.data.hangouts.some((entry) => entry.id === hangoutId),
    'the member sees the hangout',
  );
  const hangoutMessages = await apiFetch(base, `/api/hangouts/${hangoutId}/messages`, {
    cookie: owner,
  });
  assert.equal(hangoutMessages.data.messages.at(-1)?.content, 'Hello from the hangout.');

  const dm = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: owner,
    body: { userId: memberId },
  });
  assert.ok([200, 201].includes(dm.status), `open dm: ${JSON.stringify(dm.data)}`);
  const dmId = dm.data.dm.id;
  const sent = await apiFetch(base, `/api/dms/${dmId}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Hello from the feature test.', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(sent.status), `dm: ${JSON.stringify(sent.data)}`);
  const dmList = await apiFetch(base, '/api/dms', { cookie: owner });
  const dmEntry = dmList.data.dms.find((entry) => entry.dm.id === dmId);
  assert.ok(dmEntry, 'the conversation is in the list');
  assert.equal(dmEntry.dm.peer.id, memberId);
  assert.equal(dmEntry.dm.lastMessage.content, 'Hello from the feature test.');
  assert.equal(dmEntry.unread, 0, 'your own message is not unread');

  const dmReply = await apiFetch(base, `/api/dms/${dmId}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'A reply from the member.', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(dmReply.status), `dm reply: ${JSON.stringify(dmReply.data)}`);
  const ownerList = await apiFetch(base, '/api/dms', { cookie: owner });
  const ownerEntry = ownerList.data.dms.find((entry) => entry.dm.id === dmId);
  assert.equal(ownerEntry.unread, 1, 'a message from the other person is unread');
  assert.equal(ownerEntry.dm.lastMessage.content, 'A reply from the member.');

  // The collapsed list must also carry a file on the newest message.
  const fileId = await upload(base, member, {
    name: 'dm-note.txt',
    mime: 'text/plain',
    bytes: Buffer.from('A note for the DM list.'),
  });
  const fileMessage = await apiFetch(base, `/api/dms/${dmId}/messages`, {
    method: 'POST',
    cookie: member,
    body: {
      content: 'A file for the DM list.',
      id: crypto.randomUUID(),
      mediaIds: [fileId],
    },
  });
  assert.ok([200, 201].includes(fileMessage.status), `dm file: ${JSON.stringify(fileMessage.data)}`);
  const fileList = await apiFetch(base, '/api/dms', { cookie: owner });
  const fileEntry = fileList.data.dms.find((entry) => entry.dm.id === dmId);
  assert.equal(fileEntry.unread, 2, 'the file message is also unread');
  assert.equal(fileEntry.dm.lastMessage.content, 'A file for the DM list.');
  assert.equal(fileEntry.dm.lastMessage.attachments?.[0]?.name, 'dm-note.txt');
  assert.equal(fileEntry.dm.lastMessage.attachments?.[0]?.type, 'file');
  assert.ok(fileEntry.dm.lastMessage.attachments?.[0]?.size > 0);

  // An old message is outside the free window and inside the Plus window.
  const oldId = crypto.randomUUID();
  await db.run(
    `INSERT INTO messages (id, channel_id, author_id, content, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [oldId, general.id, memberId, 'ancient-search-marker', now - 2 * 365 * 24 * 60 * 60 * 1000],
  );
  const freeSearch = await apiFetch(base, '/api/search/messages?q=ancient-search-marker', {
    cookie: member,
  });
  assert.equal(freeSearch.status, 200, `free search: ${JSON.stringify(freeSearch.data)}`);
  assert.equal(freeSearch.data.results.length, 0, 'free search stops at one year');
  await db.run("UPDATE users SET plan = 'plus' WHERE id = $1", [memberId]);
  const plusSearch = await apiFetch(base, '/api/search/messages?q=ancient-search-marker', {
    cookie: member,
  });
  assert.equal(plusSearch.data.results.length, 1, 'plus search reads three years');

  // 11 MB is over the free cap and under Plus; 21 MB is over Plus and under Pro.
  for (const { size, cases } of [
    { size: 11, cases: [['free', 413], ['plus', 201]] },
    { size: 21, cases: [['plus', 413], ['pro', 201]] },
  ]) {
    const file = Buffer.alloc(size * 1024 * 1024, 7);
    for (const [plan, expected] of cases) {
      await db.run('UPDATE users SET plan = $1 WHERE id = $2', [plan, memberId]);
      const response = await fetch(`${base}/api/media?kind=file&name=big.bin`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', cookie: member },
        body: file,
      });
      assert.equal(response.status, expected, `${plan} upload of ${size} MB`);
      if (expected === 201) await response.json();
      else await response.text();
    }
  }
  await db.run("UPDATE users SET plan = 'free' WHERE id = $1", [memberId]);

  // The server still refuses a send after the channel is read-only.
  const locked = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['sendMessages'] },
  });
  assert.equal(locked.status, 200, `lock: ${JSON.stringify(locked.data)}`);
  const readOnly = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  assert.equal(readOnly.data.canSend, false);
  const accessLocked = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessLocked.data.canSend, false);

  // A base role change must change the answer too. Promote to admin, then put
  // the member role back, with the channel still locked for members.
  const promoted = await apiFetch(base, `/api/guilds/${guild.id}/members/${memberId}`, {
    method: 'PATCH',
    cookie: owner,
    body: { role: 'admin' },
  });
  assert.equal(promoted.status, 200, `promote: ${JSON.stringify(promoted.data)}`);
  const accessAdmin = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessAdmin.data.canSend, true, 'an admin is not blocked by the member override');
  const demoted = await apiFetch(base, `/api/guilds/${guild.id}/members/${memberId}`, {
    method: 'PATCH',
    cookie: owner,
    body: { role: 'member' },
  });
  assert.equal(demoted.status, 200, `demote: ${JSON.stringify(demoted.data)}`);
  const accessDemoted = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessDemoted.data.canSend, false);

  const refused = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'This must not land.', id: crypto.randomUUID() },
  });
  assert.equal(refused.status, 403, `refused send: ${JSON.stringify(refused.data)}`);

  const unlocked = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: [] },
  });
  assert.equal(unlocked.status, 200, `unlock: ${JSON.stringify(unlocked.data)}`);
  const accessOpen = await apiFetch(base, `/api/channels/${general.id}/access`, {
    cookie: member,
  });
  assert.equal(accessOpen.data.canSend, true);

  /* -------------------------------------------------- mentions and notices */

  const mentionPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Hey @feature_member, read this.', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(mentionPost.status), `mention: ${JSON.stringify(mentionPost.data)}`);

  const inbox = await apiFetch(base, '/api/mentions', { cookie: member });
  assert.equal(inbox.status, 200, `mentions: ${JSON.stringify(inbox.data)}`);
  assert.equal(inbox.data.unread, 1, 'one unread mention');
  assert.equal(inbox.data.mentions[0]?.channelId, general.id);
  assert.equal(inbox.data.mentions[0]?.author.id, ownerId);

  const readInbox = await apiFetch(base, '/api/mentions/read', {
    method: 'POST',
    cookie: member,
    body: { ids: [inbox.data.mentions[0].id] },
  });
  assert.equal(readInbox.status, 200);
  const afterRead = await apiFetch(base, '/api/mentions', { cookie: member });
  assert.equal(afterRead.data.unread, 0, 'the mention is read after the list is opened');

  // A direct reply is its own alert for the parent author. A reply to your
  // own message is not an alert.
  const ownReplies = await apiFetch(base, '/api/replies', { cookie: owner });
  assert.equal(ownReplies.status, 200);
  assert.equal(ownReplies.data.unread, 0, 'a reply to your own message is not an alert');
  const replyAlert = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: {
      content: 'This reply should reach the owner.',
      replyTo: mentionPost.data.message.id,
    },
  });
  assert.ok([200, 201].includes(replyAlert.status), `reply alert: ${JSON.stringify(replyAlert.data)}`);
  const replies = await apiFetch(base, '/api/replies', { cookie: owner });
  assert.equal(replies.status, 200, `replies: ${JSON.stringify(replies.data)}`);
  assert.equal(replies.data.unread, 1, 'one unread reply');
  assert.equal(replies.data.replies[0].content, 'This reply should reach the owner.');
  assert.match(replies.data.replies[0].parentContent, /read this/);
  assert.equal(replies.data.replies[0].author.id, memberId);
  const readReplies = await apiFetch(base, '/api/replies/read', {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(readReplies.status, 200);
  const afterReplies = await apiFetch(base, '/api/replies', { cookie: owner });
  assert.equal(afterReplies.data.unread, 0, 'opening the reply list marks it read');

  // A name in a hidden channel is not a mention: no row, no push, no content.
  const staffRoom = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'staff-room', type: 'text' },
  });
  assert.equal(staffRoom.status, 201, `staff room: ${JSON.stringify(staffRoom.data)}`);
  const staffId = staffRoom.data.channel.id;
  const hidden = await apiFetch(base, `/api/channels/${staffId}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['viewChannel'] },
  });
  assert.equal(hidden.status, 200, `hide channel: ${JSON.stringify(hidden.data)}`);
  const hiddenPost = await apiFetch(base, `/api/channels/${staffId}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: '@feature_member hidden ping', id: crypto.randomUUID() },
  });
  assert.equal(hiddenPost.status, 201, `hidden mention: ${JSON.stringify(hiddenPost.data)}`);
  const hiddenRow = await db.one('SELECT count(*)::int AS n FROM mentions WHERE message_id = $1', [
    hiddenPost.data.message.id,
  ]);
  assert.equal(hiddenRow.n, 0, 'a hidden-channel mention writes no row');
  const hiddenRead = await apiFetch(base, `/api/channels/${staffId}/messages`, {
    cookie: member,
  });
  assert.equal(hiddenRead.status, 404, 'the hidden channel stays hidden');

  // A first-message key is a stable HMAC, kept outside the daily rows.
  const onceRows = await db.all(
    "SELECT day, key FROM metric_once WHERE name = 'first_message'",
  );
  assert.ok(onceRows.length > 0, 'a sent message writes a first-message key');
  for (const row of onceRows) {
    assert.equal(row.day, 'once', 'first message is not counted again on another day');
    assert.match(row.key, /^[0-9a-f]{40}$/, 'the stored key is an HMAC');
    assert.ok(!row.key.includes(memberId) && !row.key.includes(ownerId), 'no raw user id is stored');
  }

  const prefsBefore = await apiFetch(base, '/api/notification-prefs', { cookie: member });
  assert.equal(prefsBefore.status, 200);
  assert.equal(prefsBefore.data.levels.length, 0, 'a quiet account has no saved choice');
  const offPref = await apiFetch(base, '/api/notification-prefs', {
    method: 'PUT',
    cookie: member,
    body: { guildId: guild.id, channelId: general.id, level: 'none' },
  });
  assert.equal(offPref.status, 200, `notice pref: ${JSON.stringify(offPref.data)}`);
  const prefsAfter = await apiFetch(base, '/api/notification-prefs', { cookie: member });
  assert.ok(
    prefsAfter.data.levels.some(
      (row) => row.guildId === guild.id && row.channelId === general.id && row.level === 'none',
    ),
    'the channel choice is saved',
  );
  const badPref = await apiFetch(base, '/api/notification-prefs', {
    method: 'PUT',
    cookie: member,
    body: { guildId: guild.id, level: 'sometimes' },
  });
  assert.equal(badPref.status, 400, 'a made-up level is refused');

  /* ------------------------------------------------------- hangout voice */

  async function socketFor(cookie) {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, {
      headers: { cookie },
    });
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      queue.push(data);
      for (const waiter of [...waiters]) {
        if (waiter.match(data)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(data);
        }
      }
    });
    function next(match, ms = 4000) {
      const found = queue.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve };
        waiters.push(waiter);
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(new Error('socket message timed out'));
        }, ms);
        const done = waiter.resolve;
        waiter.resolve = (value) => {
          clearTimeout(timer);
          done(value);
        };
      });
    }
    await next((data) => data.type === 'ready');
    return { ws, next };
  }

  const ownerSocket = await socketFor(owner);
  const memberSocket = await socketFor(member);
  try {
    const room = `hangout:${hangoutId}`;
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    const joinedCall = await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === room,
    );
    assert.deepEqual(joinedCall.peers, [], 'the first person is alone in the hangout call');

    memberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    const memberJoined = await memberSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === room,
    );
    assert.deepEqual(memberJoined.peers, [ownerId], 'the member sees the owner in the call');
    await ownerSocket.next(
      (data) => data.type === 'voice:join' && data.channelId === room && data.userId === memberId,
    );

    // The member leaves; the owner hears the room change. Audio itself is
    // browser-to-browser, so this check covers access and signalling only.
    memberSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
    await ownerSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === room && data.userId === memberId,
    );
  } finally {
    ownerSocket.ws.close();
    memberSocket.ws.close();
  }

  /* ------------------------------------------- custom emoji and saved list */

  async function uploadPicture(cookie, kind, name) {
    const response = await fetch(`${base}/api/media?kind=${kind}&name=${name}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', ...(cookie ? { cookie } : {}) },
      // A real 1x1 PNG, so the server's byte check accepts it.
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    const data = await response.json();
    assert.equal(response.status, 201, `emoji picture: ${JSON.stringify(data)}`);
    return data.media.id;
  }

  const emojiMedia = await uploadPicture(owner, 'emoji', 'party-parrot.png');
  const addedEmoji = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'party_parrot', mediaId: emojiMedia },
  });
  assert.equal(addedEmoji.status, 201, `add emoji: ${JSON.stringify(addedEmoji.data)}`);
  const emojiId = addedEmoji.data.emoji.id;

  const duplicateEmoji = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'party_parrot', mediaId: emojiMedia },
  });
  assert.equal(duplicateEmoji.status, 409, 'a second emoji with the same name is refused');

  // The picture is private: a signed-out visitor and a non-member get nothing.
  assert.equal((await fetch(`${base}/api/media/${emojiMedia}`)).status, 401);
  assert.equal(
    (await apiFetch(base, `/api/media/${emojiMedia}`, { cookie: member })).status,
    200,
    'a member sees the emoji picture',
  );

  const sentEmoji = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Two looks :party_parrot: and :party_parrot:', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(sentEmoji.status), `emoji message: ${JSON.stringify(sentEmoji.data)}`);
  let emojiList = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, { cookie: owner });
  assert.equal(emojiList.data.emojis[0].uses, 1, 'one message counts as one use');

  const renaming = await apiFetch(base, `/api/guilds/${guild.id}/emojis/${emojiId}`, {
    method: 'PATCH',
    cookie: owner,
    body: { name: 'party_bird' },
  });
  assert.equal(renaming.status, 200, `rename emoji: ${JSON.stringify(renaming.data)}`);
  const renamedList = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, { cookie: owner });
  assert.equal(renamedList.data.emojis[0].name, 'party_bird');
  assert.equal(renamedList.data.emojis[0].uses, 1, 'a rename keeps the count');

  const secondMedia = await uploadPicture(owner, 'emoji', 'wave.png');
  const secondEmoji = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'wave', mediaId: secondMedia },
  });
  assert.equal(secondEmoji.status, 201, `second emoji: ${JSON.stringify(secondEmoji.data)}`);
  const secondId = secondEmoji.data.emoji.id;

  const renamedClash = await apiFetch(base, `/api/guilds/${guild.id}/emojis/${emojiId}`, {
    method: 'PATCH',
    cookie: owner,
    body: { name: 'wave' },
  });
  assert.equal(renamedClash.status, 409, 'a rename cannot take another emoji name');

  const beforeOrder = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, { cookie: owner });
  assert.deepEqual(
    beforeOrder.data.emojis.map((row) => row.name),
    ['party_bird', 'wave'],
    'a new emoji goes to the end',
  );
  const reorder = await apiFetch(base, `/api/guilds/${guild.id}/emojis/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: [secondId, emojiId] },
  });
  assert.equal(reorder.status, 200, `reorder: ${JSON.stringify(reorder.data)}`);
  const afterOrder = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, { cookie: owner });
  assert.deepEqual(
    afterOrder.data.emojis.map((row) => row.name),
    ['wave', 'party_bird'],
    'the saved order is the order the list gives',
  );
  const badOrder = await apiFetch(base, `/api/guilds/${guild.id}/emojis/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: [emojiId, crypto.randomUUID()] },
  });
  assert.equal(badOrder.status, 400, 'an order with a stranger id is refused');
  const repeatedOrder = await apiFetch(base, `/api/guilds/${guild.id}/emojis/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: [secondId, secondId] },
  });
  assert.equal(repeatedOrder.status, 400, 'an order cannot repeat one emoji and drop another');

  const orderedGuild = await apiFetch(base, '/api/bootstrap', { cookie: member });
  const orderedEmoji = orderedGuild.data.guilds
    .find((entry) => entry.id === guild.id)
    ?.emojis.map((emoji) => emoji.name);
  assert.deepEqual(orderedEmoji, ['wave', 'party_bird'], 'the guild payload keeps the saved order');

  const memberTriesEmoji = await apiFetch(base, `/api/guilds/${guild.id}/emojis`, {
    method: 'POST',
    cookie: member,
    body: { name: 'sneaky', mediaId: secondMedia },
  });
  assert.equal(memberTriesEmoji.status, 403, 'a plain member cannot add emoji');

  const removedEmoji = await apiFetch(base, `/api/guilds/${guild.id}/emojis/${secondId}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(removedEmoji.status, 200);
  assert.equal(
    (await apiFetch(base, `/api/media/${secondMedia}`, { cookie: member })).status,
    404,
    'deleting an emoji also removes its picture',
  );

  const channelSave = await apiFetch(base, `/api/messages/${target.id}/save`, {
    method: 'PUT',
    cookie: member,
    body: {},
  });
  assert.equal(channelSave.status, 200, `save a channel message: ${JSON.stringify(channelSave.data)}`);
  const dmSave = await apiFetch(base, `/api/dm-messages/${sent.data.message.id}/save`, {
    method: 'PUT',
    cookie: member,
    body: {},
  });
  assert.equal(dmSave.status, 200, `save a direct message: ${JSON.stringify(dmSave.data)}`);

  const savedList = await apiFetch(base, '/api/saved', { cookie: member });
  const savedDm = savedList.data.saved.find((row) => row.id === sent.data.message.id);
  assert.ok(savedDm, 'the direct message is in the saved list');
  assert.equal(savedDm.dmId, dmId);
  assert.equal(savedDm.dmName, 'Feature Owner', 'a saved direct message names the other person');
  assert.equal(savedDm.channelId, null, 'a direct message has no channel');
  assert.ok(
    savedList.data.saved.some((row) => row.id === target.id && row.channelId === general.id),
    'the channel message is in the same list',
  );
  const savedBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.ok(savedBoot.data.savedIds.includes(sent.data.message.id), 'the bookmark is known at load');
  assert.ok(savedBoot.data.savedIds.includes(target.id), 'both kinds share one bookmark set');

  const otherCannotSee = await apiFetch(base, '/api/saved', { cookie: owner });
  assert.ok(
    !otherCannotSee.data.saved.some((row) => row.id === sent.data.message.id),
    'a saved list is private to the person who saved it',
  );

  const dmUnsave = await apiFetch(base, `/api/dm-messages/${sent.data.message.id}/save`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(dmUnsave.status, 200);
  const afterUnsave = await apiFetch(base, '/api/saved', { cookie: member });
  assert.ok(
    !afterUnsave.data.saved.some((row) => row.id === sent.data.message.id),
    'an unsaved direct message leaves the list',
  );

  /* ------------------------------------------------------------- polls */

  const pollBad = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: { question: 'Pick one', options: ['Same', 'same'], durationHours: 24 },
  });
  assert.equal(pollBad.status, 400, 'duplicate poll answers are refused');
  const pollTooFew = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: { question: 'Pick one', options: ['Only one'], durationHours: 24 },
  });
  assert.equal(pollTooFew.status, 400, 'a poll needs at least two answers');
  const pollCreated = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: owner,
    body: {
      question: 'Where should we meet?',
      options: ['Library', 'Park', 'Cafe'],
      durationHours: 24,
    },
  });
  assert.equal(pollCreated.status, 201, `create poll: ${JSON.stringify(pollCreated.data)}`);
  const pollMessage = pollCreated.data.message;
  assert.equal(pollMessage.poll.question, 'Where should we meet?');
  assert.equal(pollMessage.poll.options.length, 3);
  assert.equal(pollMessage.poll.totalVotes, 0);
  assert.equal(pollMessage.poll.myVote, null);
  assert.ok(pollMessage.poll.expiresAt > Date.now(), 'the poll has an end time');
  assert.equal(pollMessage.poll.closed, false);

  const outsiderId = crypto.randomUUID();
  await db.run(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, 'feature_outsider', 'Feature Outsider', $2, '#7c9cff', '1000', 'online', $3)`,
    [outsiderId, hashPassword(password), Date.now()],
  );
  const outsider = await login(base, 'feature_outsider', password);
  const outsiderPoll = await apiFetch(base, `/api/channels/${general.id}/polls`, {
    method: 'POST',
    cookie: outsider,
    body: { question: 'Not mine', options: ['A', 'B'], durationHours: 24 },
  });
  assert.equal(outsiderPoll.status, 404, 'an outsider cannot create a poll in this channel');
  const outsiderVote = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: outsider,
    body: { optionIndex: 0 },
  });
  assert.equal(outsiderVote.status, 404, 'an outsider cannot vote in this poll');

  const badIndex = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 9 },
  });
  assert.equal(badIndex.status, 400, 'an answer index outside the poll is refused');
  const pollOwnerSocket = await socketFor(owner);
  const pollMemberSocket = await socketFor(member);
  const publicPollEvent = pollOwnerSocket.next(
    (data) => data.type === 'message:update' && data.message?.id === pollMessage.id,
  );
  const ownPollEvent = pollMemberSocket.next(
    (data) =>
      data.type === 'message:update' &&
      data.message?.id === pollMessage.id &&
      data.message.poll &&
      Object.prototype.hasOwnProperty.call(data.message.poll, 'myVote'),
  );
  const pollVote = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 1 },
  });
  const [seenPublic, seenOwn] = await Promise.all([publicPollEvent, ownPollEvent]);
  pollOwnerSocket.ws.close();
  pollMemberSocket.ws.close();
  assert.equal(
    Object.prototype.hasOwnProperty.call(seenPublic.message.poll, 'myVote'),
    false,
    'other members do not receive the voter choice in realtime',
  );
  assert.equal(seenOwn.message.poll.myVote, 1, 'the voter sessions receive their own choice');
  assert.equal(pollVote.status, 200, `vote: ${JSON.stringify(pollVote.data)}`);
  assert.equal(pollVote.data.message.poll.myVote, 1);
  assert.equal(pollVote.data.message.poll.totalVotes, 1);
  assert.equal(pollVote.data.message.poll.options[1].votes, 1);

  const pollReadMember = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  const seenByMember = pollReadMember.data.messages.find((row) => row.id === pollMessage.id);
  assert.equal(seenByMember.poll.myVote, 1, 'the voter sees their own choice');
  assert.equal(seenByMember.poll.totalVotes, 1);
  const pollReadOwner = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: owner,
  });
  const seenByOwner = pollReadOwner.data.messages.find((row) => row.id === pollMessage.id);
  assert.equal(seenByOwner.poll.myVote, null, 'another person does not see the voter choice');
  assert.equal(seenByOwner.poll.totalVotes, 1);

  const pollMove = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(pollMove.data.message.poll.totalVotes, 1, 'changing a vote does not add a vote');
  assert.equal(pollMove.data.message.poll.options[0].votes, 1);
  assert.equal(pollMove.data.message.poll.options[1].votes, 0);
  const pollRemove = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0, remove: true },
  });
  assert.equal(pollRemove.data.message.poll.totalVotes, 0, 'clicking the chosen answer removes the vote');
  assert.equal(pollRemove.data.message.poll.myVote, null);

  await db.run('UPDATE polls SET expires_at = $1 WHERE message_id = $2', [
    Date.now() - 1000,
    pollMessage.id,
  ]);
  const pollClosedRead = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    cookie: member,
  });
  assert.equal(
    pollClosedRead.data.messages.find((row) => row.id === pollMessage.id)?.poll.closed,
    true,
    'an expired poll reads as closed',
  );
  const closedVote = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(closedVote.status, 400, 'a closed poll refuses votes');

  const pollEdit = await apiFetch(base, `/api/messages/${pollMessage.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { content: 'changed' },
  });
  assert.equal(pollEdit.status, 400, 'a poll message cannot be edited into normal text');
  await apiFetch(base, `/api/messages/${pollMessage.id}`, { method: 'DELETE', cookie: owner });
  const pollGone = await apiFetch(base, `/api/messages/${pollMessage.id}/poll/vote`, {
    method: 'POST',
    cookie: member,
    body: { optionIndex: 0 },
  });
  assert.equal(pollGone.status, 404, 'deleting a poll removes its votes with it');

  /* ------------------------------------------------ Discord emoji import */

  const discordPreview = await apiFetch(base, '/api/import/discord/preview', {
    method: 'POST',
    cookie: owner,
    body: { guildId: MOCK_GUILD_ID, token: DISCORD_GOOD_TOKEN },
  });
  assert.equal(discordPreview.status, 200, `discord preview: ${JSON.stringify(discordPreview.data)}`);
  assert.deepEqual(
    discordPreview.data.preview.emojis.map((row) => row.name),
    ['party_parrot', 'party_wave'],
    'the preview shows both Discord emoji',
  );
  assert.equal(discordPreview.data.preview.counts.emojis, 2);

  const badDiscordToken = await apiFetch(base, '/api/import/discord/preview', {
    method: 'POST',
    cookie: owner,
    body: { guildId: MOCK_GUILD_ID, token: DISCORD_BAD_TOKEN },
  });
  assert.equal(
    badDiscordToken.status,
    400,
    `a bad bot token is refused: ${JSON.stringify(badDiscordToken.data)}`,
  );
  assert.match(String(badDiscordToken.data?.error ?? ''), /bot token/i);

  const imported = await apiFetch(base, '/api/import/discord', {
    method: 'POST',
    cookie: owner,
    body: { guildId: MOCK_GUILD_ID, token: DISCORD_GOOD_TOKEN },
  });
  assert.equal(imported.status, 201, `discord import: ${JSON.stringify(imported.data)}`);
  assert.equal(imported.data.guild.name, 'Mock Discord');
  const importedGeneral = imported.data.guild.channels.find(
    (channel) => channel.name === 'general',
  );
  assert.ok(importedGeneral, 'the imported server has #general');

  const importedEmojiList = await apiFetch(
    base,
    `/api/guilds/${imported.data.guild.id}/emojis`,
    { cookie: owner },
  );
  assert.deepEqual(
    importedEmojiList.data.emojis.map((row) => row.name),
    ['party_parrot', 'party_wave'],
    'both Discord emoji were copied',
  );
  for (const emoji of importedEmojiList.data.emojis) {
    const picture = await fetch(`${base}${emoji.url}`, { headers: { cookie: owner } });
    assert.equal(picture.status, 200, `${emoji.name} has a picture`);
    assert.match(picture.headers.get('content-type') ?? '', /^image\//);
  }

  const useImported = await apiFetch(base, `/api/channels/${importedGeneral.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Imported :party_parrot:', id: crypto.randomUUID() },
  });
  assert.ok(
    [200, 201].includes(useImported.status),
    `use an imported emoji: ${JSON.stringify(useImported.data)}`,
  );
  const usedImported = await apiFetch(
    base,
    `/api/guilds/${imported.data.guild.id}/emojis`,
    { cookie: owner },
  );
  assert.equal(
    usedImported.data.emojis.find((row) => row.name === 'party_parrot')?.uses,
    1,
    'an imported emoji is usable and counted',
  );

  /* ---------------------------------------------------- first-week numbers */

  await fetch(`${base}/`);
  const ownerNumbers = await apiFetch(base, '/api/admin/metrics?days=1', { cookie: owner });
  assert.equal(ownerNumbers.status, 200, `metrics: ${JSON.stringify(ownerNumbers.data)}`);
  const counts = new Map(ownerNumbers.data.rows.map((row) => [row.name, row.count]));
  assert.ok((counts.get('active') ?? 0) > 0, 'active accounts are counted');
  assert.ok((counts.get('join') ?? 0) > 0, 'a join is counted');
  assert.ok((counts.get('first_message') ?? 0) > 0, 'a first message is counted');
  assert.ok((counts.get('invite') ?? 0) > 0, 'a made invite is counted');
  assert.ok((counts.get('visit') ?? 0) > 0, 'a home page visit is counted');
  assert.equal(ownerNumbers.data.rates?.length, 3, 'the first-week funnel has three rates');
  assert.ok(
    ownerNumbers.data.rates.every((step) => step.rate === null || Number.isFinite(step.rate)),
    'each funnel rate is a number or has no data',
  );
  const memberNumbers = await apiFetch(base, '/api/admin/metrics', { cookie: member });
  assert.equal(memberNumbers.status, 403, 'only the operator reads the numbers');

  /* ---------------------------------------------------------- group dms */

  const groupmateId = crypto.randomUUID();
  const lateId = crypto.randomUUID();
  for (const [id, username, name] of [
    [groupmateId, 'feature_group', 'Feature Group'],
    [lateId, 'feature_late', 'Feature Late'],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#ffb86b', '1000', 'online', $5)`,
      [id, username, name, hashPassword(password), now],
    );
  }
  const groupmate = await login(base, 'feature_group', password);
  const late = await login(base, 'feature_late', password);

  const notFriendGroup = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, groupmateId], name: 'Weekend Crew' },
  });
  assert.equal(
    notFriendGroup.status,
    403,
    'a group can only hold friends of the person making it',
  );
  const tooMany = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: Array.from({ length: 10 }, () => crypto.randomUUID()), name: 'Too Big' },
  });
  assert.equal(tooMany.status, 400, 'a group holds at most ten people');
  for (const [a, b] of [
    [ownerId, groupmateId],
    [memberId, groupmateId],
  ]) {
    await db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), a, b, now],
    );
  }

  const groupCreate = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, groupmateId], name: '  Weekend Crew  ' },
  });
  assert.equal(groupCreate.status, 201, `create group: ${JSON.stringify(groupCreate.data)}`);
  const groupDm = groupCreate.data.dm;
  assert.equal(groupDm.isGroup, true, 'the new conversation is a group');
  assert.equal(groupDm.name, 'Weekend Crew', 'the group keeps its name');
  assert.equal(groupDm.peer, null, 'a group has no single peer');
  assert.equal(groupDm.members.length, 3, 'all three people are in the group');

  for (const cookie of [owner, member, groupmate]) {
    const list = await apiFetch(base, '/api/dms', { cookie });
    const entry = list.data.dms.find((row) => row.dm.id === groupDm.id);
    assert.ok(entry, 'the group is in every member list');
    assert.equal(entry.dm.isGroup, true);
    assert.equal(entry.dm.name, 'Weekend Crew');
    assert.equal(entry.dm.members.length, 3);
  }

  // A group can be reported as a whole; only its members may do that.
  const groupReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: groupmate,
    body: { dmId: groupDm.id, reason: 'harassment', note: 'Group safety test' },
  });
  assert.equal(groupReport.status, 201, `report a group: ${JSON.stringify(groupReport.data)}`);
  const outsiderReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: outsider,
    body: { dmId: groupDm.id, reason: 'spam' },
  });
  assert.equal(outsiderReport.status, 404, 'an outsider cannot report a group');
  const memberReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: groupmate,
    body: { userId: ownerId, dmId: groupDm.id, reason: 'harassment', note: 'Member safety test' },
  });
  assert.equal(memberReport.status, 201, `report a member in a group: ${JSON.stringify(memberReport.data)}`);
  const operatorReports = await apiFetch(base, '/api/reports', { cookie: owner });
  assert.equal(operatorReports.status, 200, 'the operator reads the report inbox');
  const reportedGroup = operatorReports.data.reports.find((row) => row.note === 'Group safety test');
  assert.equal(reportedGroup?.dmName, 'Weekend Crew', 'a group report keeps the group name');
  const reportedMember = operatorReports.data.reports.find((row) => row.note === 'Member safety test');
  assert.equal(reportedMember?.target?.id, ownerId, 'a member report names the member');
  assert.equal(reportedMember?.dmName, 'Weekend Crew', 'a member report keeps the group name');

  // A report keeps the group name even after the group closes.
  const snapshotCreate = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, groupmateId], name: 'Snapshot Crew' },
  });
  assert.equal(snapshotCreate.status, 201, `snapshot group: ${JSON.stringify(snapshotCreate.data)}`);
  const snapshotDm = snapshotCreate.data.dm;
  const snapshotReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: groupmate,
    body: { dmId: snapshotDm.id, reason: 'spam', note: 'Snapshot test' },
  });
  assert.equal(snapshotReport.status, 201, `snapshot report: ${JSON.stringify(snapshotReport.data)}`);
  for (const [cookie, userId] of [
    [owner, ownerId],
    [member, memberId],
  ]) {
    const left = await apiFetch(base, `/api/dms/${snapshotDm.id}/members/${userId}`, {
      method: 'DELETE',
      cookie,
    });
    assert.equal(left.status, 200, 'a member leaves the snapshot group');
  }
  const afterDissolveReports = await apiFetch(base, '/api/reports', { cookie: owner });
  const dissolvedReport = afterDissolveReports.data.reports.find((row) => row.note === 'Snapshot test');
  assert.equal(
    dissolvedReport?.dmName,
    'Snapshot Crew',
    'a report keeps the group name after the group closes',
  );

  // One to one conversations keep working beside groups.
  const directAgain = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: owner,
    body: { userId: memberId },
  });
  assert.equal(directAgain.status, 201);
  assert.equal(directAgain.data.dm.id, dmId, 'the old one to one thread is reused');
  assert.equal(directAgain.data.dm.isGroup, false);
  assert.equal(directAgain.data.dm.peer.id, memberId);

  const groupOwnerSocket = await socketFor(owner);
  const groupMemberSocket = await socketFor(member);
  const groupmateSocket = await socketFor(groupmate);
  const groupLateSocket = await socketFor(late);
  try {
    const groupPost = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Hello group.', id: crypto.randomUUID() },
    });
    assert.equal(groupPost.status, 201, `group message: ${JSON.stringify(groupPost.data)}`);
    const groupMessageId = groupPost.data.message.id;
    const messageReport = await apiFetch(base, '/api/reports', {
      method: 'POST',
      cookie: groupmate,
      body: { dmMessageId: groupMessageId, reason: 'spam', note: 'Group message report test' },
    });
    assert.equal(messageReport.status, 201, `report a group message: ${JSON.stringify(messageReport.data)}`);
    const afterMessageReport = await apiFetch(base, '/api/reports', { cookie: owner });
    const reportedMessage = afterMessageReport.data.reports.find(
      (row) => row.note === 'Group message report test',
    );
    assert.equal(reportedMessage?.target?.id, ownerId, 'a group message report names its author');
    assert.equal(reportedMessage?.dmName, 'Weekend Crew', 'a group message report keeps the group name');
    const memberPush = await groupMemberSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === groupMessageId,
    );
    const groupmatePush = await groupmateSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === groupMessageId,
    );
    const typingStop = await groupMemberSocket.next(
      (data) =>
        data.type === 'dm:typing' &&
        data.dmId === groupDm.id &&
        data.userId === ownerId &&
        data.stop === true,
    );
    assert.equal(typingStop.stop, true, 'sending a group message stops its typing label');
    assert.equal(memberPush.dm?.isGroup, true, 'the pushed group view is a group');
    assert.ok(memberPush.unread >= 1, 'a group message counts as unread for other members');
    assert.equal(groupmatePush.message.content, 'Hello group.');

    for (const cookie of [member, groupmate]) {
      const list = await apiFetch(base, '/api/dms', { cookie });
      const entry = list.data.dms.find((row) => row.dm.id === groupDm.id);
      assert.ok(entry.unread >= 1, 'group messages mark the conversation unread');
      assert.equal(entry.dm.lastMessage.content, 'Hello group.');
    }
    const ownerGroupList = await apiFetch(base, '/api/dms', { cookie: owner });
    assert.equal(
      ownerGroupList.data.dms.find((row) => row.dm.id === groupDm.id)?.unread,
      0,
      'your own group message is not unread',
    );

    const groupTyping = groupMemberSocket.next(
      (data) => data.type === 'dm:typing' && data.dmId === groupDm.id && data.userId === ownerId,
    );
    await apiFetch(base, `/api/dms/${groupDm.id}/typing`, { method: 'POST', cookie: owner });
    assert.equal((await groupTyping).displayName, 'Feature Owner', 'group typing reaches other members');

    const renamePush = groupMemberSocket.next(
      (data) => data.type === 'dm:change' && data.dmId === groupDm.id && data.dm?.name === 'Saturday Crew',
    );
    const renamed = await apiFetch(base, `/api/dms/${groupDm.id}`, {
      method: 'PATCH',
      cookie: member,
      body: { name: ' Saturday Crew ' },
    });
    assert.equal(renamed.status, 200, `rename group: ${JSON.stringify(renamed.data)}`);
    assert.equal(renamed.data.dm.name, 'Saturday Crew');
    assert.equal((await renamePush).dm.name, 'Saturday Crew', 'renaming reaches every member');

    const notFriendAdd = await apiFetch(base, `/api/dms/${groupDm.id}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(notFriendAdd.status, 403, 'only friends can be added to a group');
    await db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), ownerId, lateId, now],
    );
    const lateChange = groupLateSocket.next(
      (data) => data.type === 'dm:change' && data.dmId === groupDm.id && data.dm?.members?.length === 4,
    );
    const added = await apiFetch(base, `/api/dms/${groupDm.id}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(added.status, 200, `add member: ${JSON.stringify(added.data)}`);
    assert.equal(added.data.dm.members.length, 4, 'the added friend joins the group');
    const lateView = await lateChange;
    assert.equal(lateView.dm.members.length, 4);
    const lateHistory = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, { cookie: late });
    assert.equal(lateHistory.status, 200, 'a new group member can read the history');
    assert.ok(lateHistory.data.messages.some((row) => row.id === groupMessageId));
    assert.equal(
      lateHistory.data.messages.find((row) => row.id === groupMessageId)?.author?.displayName,
      'Feature Owner',
      'old messages carry their writer for a newly added member',
    );
    const lateListAfterAdd = await apiFetch(base, '/api/dms', { cookie: late });
    assert.equal(
      lateListAfterAdd.data.dms.find((row) => row.dm.id === groupDm.id)?.unread,
      0,
      'history from before joining is not counted as unread',
    );
    const groupmatePost = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, {
      method: 'POST',
      cookie: groupmate,
      body: { content: 'A line from the groupmate.', id: crypto.randomUUID() },
    });
    assert.equal(groupmatePost.status, 201, 'a second member writes in the group');
    const duplicateAdd = await apiFetch(base, `/api/dms/${groupDm.id}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(duplicateAdd.status, 409, 'an existing member is not added twice');

    // Saved group messages and search name the group, not a missing peer.
    const groupSave = await apiFetch(base, `/api/dm-messages/${groupMessageId}/save`, {
      method: 'PUT',
      cookie: member,
      body: {},
    });
    assert.equal(groupSave.status, 200);
    const savedGroups = await apiFetch(base, '/api/saved', { cookie: member });
    const savedGroup = savedGroups.data.saved.find((row) => row.id === groupMessageId);
    assert.ok(savedGroup, 'a group message can be saved');
    assert.equal(savedGroup.dmName, 'Saturday Crew', 'a saved group message names the group');
    const searchGroup = await apiFetch(base, '/api/search/messages?q=Hello%20group', {
      cookie: member,
    });
    assert.ok(
      searchGroup.data.results.some(
        (row) => row.dmId === groupDm.id && row.channelName === 'Saturday Crew',
      ),
      'search finds group messages and names the group',
    );
    // A removed member no longer finds or reads the group.
    const groupRoom = `dm:${groupDm.id}`;

    // A group call rings every other member and holds more than two people.
    groupOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const groupOwnerJoin = await groupOwnerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.deepEqual(groupOwnerJoin.peers, [], 'the first caller starts alone');
    for (const socket of [groupMemberSocket, groupmateSocket, groupLateSocket]) {
      const ring = await socket.next(
        (data) => data.type === 'dm:call' && data.dmId === groupDm.id && data.from?.id === ownerId,
      );
      assert.equal(ring.channelId, groupRoom, 'every other member is rung');
    }
    groupMemberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const groupMemberJoin = await groupMemberSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.deepEqual(groupMemberJoin.peers, [ownerId], 'the second member joins the group call');
    await groupOwnerSocket.next(
      (data) => data.type === 'voice:join' && data.channelId === groupRoom && data.userId === memberId,
    );
    groupmateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const groupmateJoin = await groupmateSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.equal(groupmateJoin.peers.length, 2, 'a group call has room for a third person');
    assert.ok(groupmateJoin.peers.includes(ownerId) && groupmateJoin.peers.includes(memberId));
    groupLateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    const lateJoin = await groupLateSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    assert.equal(lateJoin.peers.length, 3, 'a fourth member joins the same call');

    // Everyone leaves; the empty room ends the call for the members.
    for (const socket of [groupOwnerSocket, groupMemberSocket, groupmateSocket, groupLateSocket]) {
      socket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: groupRoom }));
    }
    await groupOwnerSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === groupRoom && data.userId === lateId,
    );
    await groupOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === groupDm.id,
    );

    // Removing someone from the group also takes them out of the call and
    // makes the conversation disappear for them.
    groupmateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    await groupmateSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === groupRoom,
    );
    const removedEvent = groupmateSocket.next(
      (data) => data.type === 'dm:removed' && data.dmId === groupDm.id,
    );
    const removedVoice = groupmateSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === groupRoom && data.userId === groupmateId,
    );
    const afterRemoveChange = groupOwnerSocket.next(
      (data) => data.type === 'dm:change' && data.dmId === groupDm.id && data.dm?.members?.length === 3,
    );
    const removed = await apiFetch(base, `/api/dms/${groupDm.id}/members/${groupmateId}`, {
      method: 'DELETE',
      cookie: owner,
    });
    assert.equal(removed.status, 200, `remove member: ${JSON.stringify(removed.data)}`);
    assert.equal(removed.data.dm.members.length, 3);
    await removedEvent;
    await removedVoice;
    assert.equal((await afterRemoveChange).dm.members.length, 3);
    const removedList = await apiFetch(base, '/api/dms', { cookie: groupmate });
    assert.ok(!removedList.data.dms.some((row) => row.dm.id === groupDm.id), 'the group leaves their list');
    const removedRead = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, { cookie: groupmate });
    assert.equal(removedRead.status, 404, 'a removed member cannot read group messages');
    const gracefulHistory = await apiFetch(base, `/api/dms/${groupDm.id}/messages`, { cookie: member });
    assert.equal(
      gracefulHistory.data.messages.find((row) => row.content === 'A line from the groupmate.')?.author
        ?.displayName,
      'Feature Group',
      'a removed member keeps their name on old messages',
    );
    const removedSave = await apiFetch(base, `/api/dm-messages/${groupMessageId}/save`, {
      method: 'PUT',
      cookie: groupmate,
      body: {},
    });
    assert.equal(removedSave.status, 404, 'a removed member cannot save group messages');
    const removedTyping = await apiFetch(base, `/api/dms/${groupDm.id}/typing`, {
      method: 'POST',
      cookie: groupmate,
    });
    assert.equal(removedTyping.status, 404, 'a removed member cannot type in the group');
    const removedCall = groupmateSocket.next(
      (data) => data.type === 'voice:error' && data.message === 'That call is not yours to join.',
    );
    groupmateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: groupRoom }));
    await removedCall;

    // One person leaves, then another: the group disappears when only one is left.
    const leaveSelf = await apiFetch(base, `/api/dms/${groupDm.id}/members/${lateId}`, {
      method: 'DELETE',
      cookie: late,
    });
    assert.equal(leaveSelf.status, 200, 'a member can leave a group');
    const afterLeave = await apiFetch(base, '/api/dms', { cookie: owner });
    const remainingGroup = afterLeave.data.dms.find((row) => row.dm.id === groupDm.id);
    assert.ok(remainingGroup, 'the group stays while two people remain');
    assert.equal(remainingGroup.dm.members.length, 2);
    const lastLeave = await apiFetch(base, `/api/dms/${groupDm.id}/members/${memberId}`, {
      method: 'DELETE',
      cookie: member,
    });
    assert.equal(lastLeave.status, 200, 'leaving the last pair closes the group');
    for (const cookie of [owner, member]) {
      const list = await apiFetch(base, '/api/dms', { cookie });
      assert.ok(!list.data.dms.some((row) => row.dm.id === groupDm.id), 'a closed group is gone');
    }

    // Adding a third person to a one to one thread turns that thread into a
    // group and keeps its history. A new one to one thread still works.
    const directLate = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: owner,
      body: { userId: lateId },
    });
    assert.equal(directLate.status, 201, `one to one with late: ${JSON.stringify(directLate.data)}`);
    const directLateId = directLate.data.dm.id;
    assert.equal(directLate.data.dm.isGroup, false);
    const directLateMessage = await apiFetch(base, `/api/dms/${directLateId}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'History before the group.', id: crypto.randomUUID() },
    });
    assert.equal(directLateMessage.status, 201);
    const converted = await apiFetch(base, `/api/dms/${directLateId}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [memberId] },
    });
    assert.equal(converted.status, 200, `convert one to one: ${JSON.stringify(converted.data)}`);
    assert.equal(converted.data.dm.id, directLateId, 'the conversation id stays the same');
    assert.equal(converted.data.dm.isGroup, true, 'adding a third person makes a group');
    assert.equal(converted.data.dm.members.length, 3);
    const convertedHistory = await apiFetch(base, `/api/dms/${directLateId}/messages`, {
      cookie: late,
    });
    assert.equal(convertedHistory.status, 200);
    assert.equal(convertedHistory.data.messages[0].content, 'History before the group.');
    const freshDirect = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: owner,
      body: { userId: lateId },
    });
    assert.equal(freshDirect.status, 201);
    assert.notEqual(freshDirect.data.dm.id, directLateId, 'a new one to one thread opens after the conversion');
    assert.equal(freshDirect.data.dm.isGroup, false);

    // Blocking stops a one to one thread from being turned into a group to
    // get around the block, and a group cannot join two people who blocked
    // each other.
    const blockedPairDm = await apiFetch(base, '/api/dms', {
      method: 'POST',
      cookie: member,
      body: { userId: groupmateId },
    });
    assert.equal(blockedPairDm.status, 201, `blocked pair dm: ${JSON.stringify(blockedPairDm.data)}`);
    const blockedPairId = blockedPairDm.data.dm.id;
    const blockResult = await apiFetch(base, `/api/blocks/${groupmateId}`, {
      method: 'POST',
      cookie: member,
    });
    assert.equal(blockResult.status, 200, 'the member blocks the groupmate');
    const blockedConvert = await apiFetch(base, `/api/dms/${blockedPairId}/members`, {
      method: 'POST',
      cookie: groupmate,
      body: { userIds: [ownerId] },
    });
    assert.equal(
      blockedConvert.status,
      403,
      'a blocked one to one conversation cannot be turned into a group',
    );
    const blockedGroup = await apiFetch(base, '/api/dms/group', {
      method: 'POST',
      cookie: owner,
      body: { userIds: [memberId, groupmateId], name: 'Blocked pair' },
    });
    assert.equal(
      blockedGroup.status,
      403,
      'a new group cannot hold two people who blocked each other',
    );

    // Blocking protects shared groups: the blocked person leaves every shared
    // group, loses its history and call, and cannot be added back.
    const lateRemoved = groupLateSocket.next(
      (data) => data.type === 'dm:removed' && data.dmId === directLateId,
    );
    const blockLate = await apiFetch(base, `/api/blocks/${lateId}`, {
      method: 'POST',
      cookie: owner,
    });
    assert.equal(blockLate.status, 200, 'the owner blocks the late member');
    await lateRemoved;
    const ownerAfterBlock = await apiFetch(base, '/api/dms', { cookie: owner });
    const blockedGroupEntry = ownerAfterBlock.data.dms.find((row) => row.dm.id === directLateId);
    assert.ok(blockedGroupEntry, 'the shared group stays for the people left');
    assert.ok(
      blockedGroupEntry.dm.members.every((member) => member.id !== lateId),
      'the blocked person is removed from the shared group',
    );
    const lateAfterBlock = await apiFetch(base, '/api/dms', { cookie: late });
    assert.ok(
      !lateAfterBlock.data.dms.some((row) => row.dm.id === directLateId),
      'the blocked person loses the shared group',
    );
    const lateGroupRead = await apiFetch(base, `/api/dms/${directLateId}/messages`, {
      cookie: late,
    });
    assert.equal(lateGroupRead.status, 404, 'the blocked person cannot read the group');
    const reAddLate = await apiFetch(base, `/api/dms/${directLateId}/members`, {
      method: 'POST',
      cookie: owner,
      body: { userIds: [lateId] },
    });
    assert.equal(reAddLate.status, 403, 'a blocked person cannot be added back to the group');
    const reAddLateByMember = await apiFetch(base, `/api/dms/${directLateId}/members`, {
      method: 'POST',
      cookie: member,
      body: { userIds: [lateId] },
    });
    assert.equal(
      reAddLateByMember.status,
      403,
      'another member cannot add someone blocked by a group member',
    );
    const lateGroupCall = groupLateSocket.next(
      (data) => data.type === 'voice:error' && data.message === 'That call is not yours to join.',
    );
    groupLateSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: `dm:${directLateId}` }));
    await lateGroupCall;
  } finally {
    groupOwnerSocket.ws.close();
    groupMemberSocket.ws.close();
    groupmateSocket.ws.close();
    groupLateSocket.ws.close();
  }

  /* --------------------------------------- notices, invites, sessions, plans */

  const comfortGuestId = crypto.randomUUID();
  const declineGuestId = crypto.randomUUID();
  const sessionUserId = crypto.randomUUID();
  for (const [id, username, name] of [
    [comfortGuestId, 'feature_comfort', 'Feature Comfort'],
    [declineGuestId, 'feature_decline', 'Feature Decline'],
    [sessionUserId, 'feature_session', 'Feature Session'],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#8cd6ff', '1000', 'online', $5)`,
      [id, username, name, hashPassword(password), now],
    );
  }
  const comfortGuest = await login(base, 'feature_comfort', password);
  const declineGuest = await login(base, 'feature_decline', password);
  for (const friendId of [comfortGuestId, declineGuestId, outsiderId]) {
    await db.run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'accepted', $4)",
      [crypto.randomUUID(), ownerId, friendId, now],
    );
  }

  const comfortGroupCreate = await apiFetch(base, '/api/dms/group', {
    method: 'POST',
    cookie: owner,
    body: { userIds: [memberId, comfortGuestId], name: 'Comfort Crew' },
  });
  assert.equal(comfortGroupCreate.status, 201, `comfort group: ${JSON.stringify(comfortGroupCreate.data)}`);
  const comfortGroup = comfortGroupCreate.data.dm;

  // Group notice choices: mentions only still rings for a mention, and a muted
  // group drops both the sound flag and the phone push.
  const defaultNotify = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
    cookie: comfortGuest,
  });
  assert.deepEqual(defaultNotify.data, { level: 'all', sound: true });
  const guestNotify = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
    method: 'PUT',
    cookie: comfortGuest,
    body: { level: 'mentions', sound: true },
  });
  assert.equal(guestNotify.status, 200);
  const memberNotify = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
    method: 'PUT',
    cookie: member,
    body: { level: 'none', sound: true },
  });
  assert.equal(memberNotify.status, 200);

  const notifyOwnerSocket = await socketFor(owner);
  const notifyMemberSocket = await socketFor(member);
  const notifyGuestSocket = await socketFor(comfortGuest);
  try {
    const quietPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Quiet group line.', id: crypto.randomUUID() },
    });
    assert.equal(quietPost.status, 201);
    const quietId = quietPost.data.message.id;
    const quietGuest = await notifyGuestSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === quietId,
    );
    assert.equal(quietGuest.silent, true, 'mentions-only without a mention is silent');
    const quietMember = await notifyMemberSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === quietId,
    );
    assert.equal(quietMember.silent, true, 'a muted group message is silent');

    const mentionPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Hello @feature_comfort please look.', id: crypto.randomUUID() },
    });
    assert.equal(mentionPost.status, 201);
    const mentionId = mentionPost.data.message.id;
    const mentionGuest = await notifyGuestSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === mentionId,
    );
    assert.equal(mentionGuest.silent, false, 'a mention breaks through mentions-only');
    const mentionMember = await notifyMemberSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === mentionId,
    );
    assert.equal(mentionMember.silent, true, 'a muted group stays silent even for a mention');

    const soundOffSave = await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
      method: 'PUT',
      cookie: comfortGuest,
      body: { level: 'all', sound: false },
    });
    assert.equal(soundOffSave.status, 200);
    const soundOffPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Quiet line with sound off.', id: crypto.randomUUID() },
    });
    assert.equal(soundOffPost.status, 201);
    const soundOffGuest = await notifyGuestSocket.next(
      (data) => data.type === 'dm:create' && data.message?.id === soundOffPost.data.message.id,
    );
    assert.equal(
      soundOffGuest.silent,
      true,
      'turning sound off makes a group message silent even with all notices',
    );
    await apiFetch(base, `/api/dms/${comfortGroup.id}/notify`, {
      method: 'PUT',
      cookie: comfortGuest,
      body: { level: 'mentions', sound: true },
    });
  } finally {
    notifyOwnerSocket.ws.close();
    notifyMemberSocket.ws.close();
    notifyGuestSocket.ws.close();
  }

  // Invitations can be declined, accepted, or replaced by a revocable link.
  const declinedInvite = await apiFetch(base, `/api/dms/${comfortGroup.id}/invites`, {
    method: 'POST',
    cookie: owner,
    body: { userId: declineGuestId },
  });
  assert.equal(declinedInvite.status, 201, `send invite: ${JSON.stringify(declinedInvite.data)}`);
  const pendingDecline = await apiFetch(base, '/api/dm-invites', { cookie: declineGuest });
  assert.ok(
    pendingDecline.data.invites.some((invite) => invite.id === declinedInvite.data.inviteId),
    'the invitee sees the pending invitation',
  );
  const declined = await apiFetch(base, `/api/dm-invites/${declinedInvite.data.inviteId}/decline`, {
    method: 'POST',
    cookie: declineGuest,
  });
  assert.equal(declined.status, 200, 'an invitation can be declined');
  const afterDecline = await apiFetch(base, `/api/dm-invites`, { cookie: declineGuest });
  assert.ok(
    !afterDecline.data.invites.some((invite) => invite.id === declinedInvite.data.inviteId),
    'a declined invitation disappears',
  );

  const acceptedInvite = await apiFetch(base, `/api/dms/${comfortGroup.id}/invites`, {
    method: 'POST',
    cookie: owner,
    body: { userId: outsiderId },
  });
  assert.equal(acceptedInvite.status, 201, `send second invite: ${JSON.stringify(acceptedInvite.data)}`);
  const accepted = await apiFetch(base, `/api/dm-invites/${acceptedInvite.data.inviteId}/accept`, {
    method: 'POST',
    cookie: outsider,
  });
  assert.equal(accepted.status, 200, 'an invitation can be accepted');
  assert.ok(
    accepted.data.dm.members.some((member) => member.id === outsiderId),
    'accepting an invitation adds the person to the group',
  );

  const noLink = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, { cookie: owner });
  assert.equal(noLink.data.link, null, 'a group has no link until one is made');
  const madeLink = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(madeLink.status, 201, `make invite link: ${JSON.stringify(madeLink.data)}`);
  const linkCode = madeLink.data.link.code;
  const joinedByLink = await apiFetch(base, `/api/dm-invite-links/${linkCode}/join`, {
    method: 'POST',
    cookie: declineGuest,
  });
  assert.equal(joinedByLink.status, 200, `join by link: ${JSON.stringify(joinedByLink.data)}`);
  assert.ok(
    joinedByLink.data.dm.members.some((member) => member.id === declineGuestId),
    'an invite link adds the signed-in person',
  );
  const revoked = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(revoked.status, 200, 'the invite link can be revoked');
  const afterRevoke = await apiFetch(base, `/api/dms/${comfortGroup.id}/invite-link`, {
    cookie: owner,
  });
  assert.equal(afterRevoke.data.link, null, 'a revoked link is gone');
  const lateJoin = await apiFetch(base, `/api/dm-invite-links/${linkCode}/join`, {
    method: 'POST',
    cookie: late,
  });
  assert.equal(lateJoin.status, 404, 'a revoked link cannot be used');

  // Missed group calls leave a short private list.
  const missedPost = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
    method: 'POST',
    cookie: comfortGuest,
    body: { callerId: ownerId },
  });
  assert.equal(missedPost.status, 201, `log missed call: ${JSON.stringify(missedPost.data)}`);
  const missedList = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
    cookie: comfortGuest,
  });
  assert.equal(missedList.data.missed[0]?.caller?.id, ownerId, 'the missed call names the caller');
  const missedByOutsider = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
    method: 'POST',
    cookie: late,
    body: { callerId: ownerId },
  });
  assert.equal(missedByOutsider.status, 404, 'outsiders cannot write missed calls');
  const missedDismiss = await apiFetch(
    base,
    `/api/dms/${comfortGroup.id}/missed/${missedPost.data.missed.id}`,
    { method: 'DELETE', cookie: comfortGuest },
  );
  assert.equal(missedDismiss.status, 200, 'a missed call can be dismissed');

  // Group calls announce an open room, respect Do Not Disturb, and clear it.
  const callGuestSocket = await socketFor(comfortGuest);
  const callMemberSocket = await socketFor(member);
  const callOwnerSocket = await socketFor(owner);
  try {
    await db.run("UPDATE users SET status = 'dnd' WHERE id = $1", [comfortGuestId]);
    const room = `dm:${comfortGroup.id}`;
    callOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    await callOwnerSocket.next((data) => data.type === 'voice:joined' && data.channelId === room);
    const guestActive = await callGuestSocket.next(
      (data) => data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === true,
    );
    assert.equal(guestActive.count, 1, 'the active call shows how many people are in it');
    const memberActive = await callMemberSocket.next(
      (data) => data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === true,
    );
    assert.equal(memberActive.count, 1);
    const memberRing = await callMemberSocket.next(
      (data) => data.type === 'dm:call' && data.dmId === comfortGroup.id,
    );
    assert.equal(memberRing.from.id, ownerId, 'online members ring');
    const callSnapshot = await apiFetch(base, '/api/dms', { cookie: member });
    const snapshotEntry = callSnapshot.data.dms.find((entry) => entry.dm.id === comfortGroup.id);
    assert.equal(
      snapshotEntry?.activeCall?.count,
      1,
      'the DM list carries the open group-call snapshot for reloads and late opens',
    );
    const guestNoRing = await callGuestSocket
      .next((data) => data.type === 'dm:call' && data.dmId === comfortGroup.id, 700)
      .then(() => false)
      .catch(() => true);
    assert.equal(guestNoRing, true, 'a person on Do Not Disturb is not rung');
    callOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
    const guestEnded = await callGuestSocket.next(
      (data) => data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === false,
    );
    assert.equal(guestEnded.count, 0, 'the active call clears when the room empties');
  } finally {
    callGuestSocket.ws.close();
    callMemberSocket.ws.close();
    callOwnerSocket.ws.close();
  }

  // The server records the missed call when the ring timeout runs out, even
  // for a Do Not Disturb or offline member, and tells open tabs.
  const missedOwnerSocket = await socketFor(owner);
  const missedMemberSocket = await socketFor(member);
  try {
    const room = `dm:${comfortGroup.id}`;
    missedOwnerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    await missedOwnerSocket.next((data) => data.type === 'voice:joined' && data.channelId === room);
    const missedEvent = await missedMemberSocket.next(
      (data) => data.type === 'dm:missed' && data.dmId === comfortGroup.id,
      4000,
    );
    assert.equal(missedEvent.missed?.caller?.id, ownerId, 'the server names the caller in a missed call');
    const memberMissed = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
      cookie: member,
    });
    assert.equal(
      memberMissed.data.missed[0]?.id,
      missedEvent.missed.id,
      'the server missed-call entry is stored for an unanswered ring',
    );
    const dndMissed = await apiFetch(base, `/api/dms/${comfortGroup.id}/missed`, {
      cookie: comfortGuest,
    });
    assert.equal(
      dndMissed.data.missed[0]?.caller?.id,
      ownerId,
      'a Do Not Disturb or offline member still gets the missed-call entry',
    );
    missedOwnerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
    await missedMemberSocket.next(
      (data) =>
        data.type === 'dm:call-active' && data.dmId === comfortGroup.id && data.active === false,
      2000,
    );
  } finally {
    missedOwnerSocket.ws.close();
    missedMemberSocket.ws.close();
  }

  // Reports keep a bounded snapshot of the message and nearby lines, plus a
  // private operator note that only the operator can change.
  const contextPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Context snapshot message.' },
  });
  assert.equal(contextPost.status, 201, `context message: ${JSON.stringify(contextPost.data)}`);
  const contextReport = await apiFetch(base, '/api/reports', {
    method: 'POST',
    cookie: member,
    body: { messageId: contextPost.data.message.id, reason: 'spam', note: 'Context snapshot test' },
  });
  assert.equal(contextReport.status, 201, `context report: ${JSON.stringify(contextReport.data)}`);
  const reportsWithContext = await apiFetch(base, '/api/reports', { cookie: owner });
  const contextRow = reportsWithContext.data.reports.find((row) => row.note === 'Context snapshot test');
  assert.equal(contextRow?.context?.kind, 'channel', 'a channel report stores its snapshot kind');
  assert.equal(contextRow?.context?.message?.content, 'Context snapshot message.', 'the snapshot keeps the reported text');
  assert.equal(contextRow?.context?.channelName, 'general', 'the snapshot keeps the channel name');
  assert.ok(Array.isArray(contextRow?.context?.nearby), 'the snapshot keeps nearby lines');
  const groupContextRow = reportsWithContext.data.reports.find((row) => row.note === 'Group safety test');
  assert.equal(groupContextRow?.context?.kind, 'group', 'a group report snapshots the group');
  assert.ok(
    groupContextRow?.context?.members?.includes('Feature Owner'),
    'the group snapshot keeps member names',
  );
  const messageContextRow = reportsWithContext.data.reports.find(
    (row) => row.note === 'Group message report test',
  );
  assert.equal(messageContextRow?.context?.message?.content, 'Hello group.', 'a message report keeps its text');
  const noteSave = await apiFetch(base, `/api/reports/${contextRow.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { operatorNote: '  private context note  ' },
  });
  assert.equal(noteSave.status, 200, 'an operator can save a private note');
  assert.equal(noteSave.data.operatorNote, 'private context note');
  const memberNote = await apiFetch(base, `/api/reports/${contextRow.id}`, {
    method: 'PATCH',
    cookie: member,
    body: { operatorNote: 'not allowed' },
  });
  assert.equal(memberNote.status, 403, 'a normal account cannot write operator notes');
  const handledWithNote = await apiFetch(base, `/api/reports/${contextRow.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { handled: true },
  });
  assert.equal(handledWithNote.data.handled, true);
  assert.equal(handledWithNote.data.operatorNote, 'private context note', 'handling a report keeps its note');

  // Signed-in devices: a new login alerts open tabs and creates a new row.
  const sessionLoginA = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_session', password },
  });
  assert.equal(sessionLoginA.status, 200, `session login A: ${JSON.stringify(sessionLoginA.data)}`);
  const sessionA = sessionLoginA.cookie;
  const sessionSocket = await socketFor(sessionA);
  const sessionLoginB = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_session', password },
  });
  assert.equal(sessionLoginB.status, 200);
  const sessionB = sessionLoginB.cookie;
  const signInAlert = await sessionSocket.next((data) => data.type === 'security:alert');
  assert.ok(signInAlert.device, 'a new sign-in sends a device notice');
  const sessionList = await apiFetch(base, '/api/account/sessions', { cookie: sessionA });
  assert.equal(sessionList.status, 200, 'the session list answers');
  const currentSession = sessionList.data.sessions.find((row) => row.current);
  assert.ok(currentSession, 'the current device is marked');
  assert.ok(sessionList.data.sessions.length >= 2, 'both sign-ins are listed');
  assert.ok(sessionList.data.logins.length >= 2, 'recent sign-ins are recorded');
  assert.ok(currentSession.device.length > 0, 'each device has a short readable name');
  const otherSession = sessionList.data.sessions.find((row) => !row.current);
  const signOutOne = await apiFetch(base, `/api/account/sessions/${otherSession.id}`, {
    method: 'DELETE',
    cookie: sessionA,
  });
  assert.equal(signOutOne.status, 200, 'one device can be signed out');
  const revokedMe = await apiFetch(base, '/api/me', { cookie: sessionB });
  assert.equal(revokedMe.status, 401, 'a signed-out device loses its session');
  const keptMe = await apiFetch(base, '/api/me', { cookie: sessionA });
  assert.equal(keptMe.status, 200, 'the current device stays signed in');
  const sessionLoginC = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_session', password },
  });
  const sessionC = sessionLoginC.cookie;
  const signOutAll = await apiFetch(base, '/api/account/sessions', {
    method: 'DELETE',
    cookie: sessionA,
  });
  assert.equal(signOutAll.status, 200, 'all other devices can be signed out');
  assert.ok(signOutAll.data.signedOut >= 1);
  const revokedAll = await apiFetch(base, '/api/me', { cookie: sessionC });
  assert.equal(revokedAll.status, 401, 'sign out all other devices ends them');
  const stillHere = await apiFetch(base, '/api/me', { cookie: sessionA });
  assert.equal(stillHere.status, 200, 'sign out all keeps this device');
  sessionSocket.ws.close();

  // Drafts save per conversation and can be cleared.
  const draftScope = `channel:${general.id}`;
  const draftSave = await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: 'Draft in progress' },
  });
  assert.equal(draftSave.status, 200, 'a draft can be saved');
  const draftList = await apiFetch(base, '/api/drafts', { cookie: owner });
  assert.equal(
    draftList.data.drafts.find((row) => row.scope === draftScope)?.content,
    'Draft in progress',
    'the draft is returned for its conversation',
  );
  await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: '' },
  });
  const draftAfterClear = await apiFetch(base, '/api/drafts', { cookie: owner });
  assert.ok(
    !draftAfterClear.data.drafts.some((row) => row.scope === draftScope),
    'clearing a draft removes it',
  );
  await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: 'Owner-only draft' },
  });
  const memberDrafts = await apiFetch(base, '/api/drafts', { cookie: member });
  assert.ok(
    !memberDrafts.data.drafts.some((row) => row.scope === draftScope),
    'drafts are private to each account',
  );
  await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: draftScope, content: '' },
  });
  const badDraft = await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: owner,
    body: { scope: 'bad', content: 'Nope' },
  });
  assert.equal(badDraft.status, 400, 'a draft needs a real conversation');
  const hiddenDraft = await apiFetch(base, '/api/drafts', {
    method: 'PUT',
    cookie: outsider,
    body: { scope: draftScope, content: 'Outsider' },
  });
  assert.equal(hiddenDraft.status, 404, 'a draft cannot target a channel you cannot see');

  // Scheduled messages deliver on time, and a canceled one never sends.
  const sendAt = Date.now() + 1800;
  const scheduledChannel = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'channel', targetId: general.id, content: 'Scheduled hello from API', sendAt },
  });
  assert.equal(scheduledChannel.status, 201, `schedule channel: ${JSON.stringify(scheduledChannel.data)}`);
  const scheduledDm = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'dm', targetId: dmId, content: 'Scheduled dm from API', sendAt },
  });
  assert.equal(scheduledDm.status, 201, `schedule dm: ${JSON.stringify(scheduledDm.data)}`);
  const scheduledCancel = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'channel', targetId: general.id, content: 'Canceled scheduled line', sendAt: sendAt + 50 },
  });
  assert.equal(scheduledCancel.status, 201);
  const scheduledList = await apiFetch(base, '/api/scheduled', { cookie: owner });
  assert.ok(
    scheduledList.data.scheduled.some((row) => row.id === scheduledChannel.data.scheduled.id),
    'the scheduled list shows the queued message',
  );
  const cancelResult = await apiFetch(base, `/api/scheduled/${scheduledCancel.data.scheduled.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(cancelResult.status, 200, 'a scheduled message can be canceled');
  const tooSoon = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: owner,
    body: { scope: 'channel', targetId: general.id, content: 'Too soon', sendAt: Date.now() - 5000 },
  });
  assert.equal(tooSoon.status, 400, 'a time in the past is refused');
  const everyoneScheduled = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: member,
    body: {
      scope: 'channel',
      targetId: general.id,
      content: '@everyone scheduled ping',
      sendAt: Date.now() + 5000,
    },
  });
  assert.equal(
    everyoneScheduled.status,
    403,
    'a scheduled @everyone needs the mention permission at queue time',
  );
  let channelDelivered = false;
  let dmDelivered = false;
  for (let attempt = 0; attempt < 24 && !(channelDelivered && dmDelivered); attempt += 1) {
    await sleep(500);
    if (!channelDelivered) {
      const page = await apiFetch(base, `/api/channels/${general.id}/messages?limit=100`, {
        cookie: owner,
      });
      channelDelivered = (page.data.messages ?? []).some(
        (message) => message.content === 'Scheduled hello from API',
      );
    }
    if (!dmDelivered) {
      const dmPage = await apiFetch(base, `/api/dms/${dmId}/messages?limit=100`, { cookie: owner });
      dmDelivered = (dmPage.data.messages ?? []).some(
        (message) => message.content === 'Scheduled dm from API',
      );
    }
  }
  assert.ok(channelDelivered, 'a scheduled channel message is sent when due');
  assert.ok(dmDelivered, 'a scheduled direct message is sent when due');
  const afterSchedule = await apiFetch(base, `/api/channels/${general.id}/messages?limit=100`, {
    cookie: owner,
  });
  assert.ok(
    !(afterSchedule.data.messages ?? []).some((message) => message.content === 'Canceled scheduled line'),
    'a canceled scheduled message is never sent',
  );

  // A scheduled channel message cannot bypass slow mode: if the sender uses
  // the slow-mode slot just before the scheduled time, delivery moves forward.
  await db.run('UPDATE channels SET slowmode_seconds = 10 WHERE id = $1', [general.id]);
  try {
    const guarded = await apiFetch(base, '/api/scheduled', {
      method: 'POST',
      cookie: owner,
      body: {
        scope: 'channel',
        targetId: general.id,
        content: 'Slow-mode guarded scheduled line',
        sendAt: Date.now() + 1100,
      },
    });
    assert.equal(guarded.status, 201, `guarded scheduled line: ${JSON.stringify(guarded.data)}`);
    await sleep(900);
    const live = await apiFetch(base, `/api/channels/${general.id}/messages`, {
      method: 'POST',
      cookie: owner,
      body: { content: 'Live line takes the slow slot.' },
    });
    assert.equal(live.status, 201, 'the live line uses the slow-mode slot');
    await sleep(2800);
    const guardedPage = await apiFetch(base, `/api/channels/${general.id}/messages?limit=100`, {
      cookie: owner,
    });
    assert.ok(
      !(guardedPage.data.messages ?? []).some(
        (message) => message.content === 'Slow-mode guarded scheduled line',
      ),
      'slow mode moves a scheduled message forward instead of letting it bypass',
    );
    const stillQueued = await apiFetch(base, '/api/scheduled', { cookie: owner });
    assert.ok(
      stillQueued.data.scheduled.some((row) => row.id === guarded.data.scheduled.id),
      'the deferred scheduled message stays in the queue',
    );
    await apiFetch(base, `/api/scheduled/${guarded.data.scheduled.id}`, {
      method: 'DELETE',
      cookie: owner,
    });
  } finally {
    await db.run('UPDATE channels SET slowmode_seconds = 0 WHERE id = $1', [general.id]);
  }

  /* ---------------------------------- appearance, server folders and pages */

  const badAppearance = await apiFetch(base, '/api/account/appearance', {
    method: 'PUT',
    cookie: owner,
    body: {
      appearance: { theme: 'not-a-theme', customUrl: 'javascript:alert(1)', dim: 999 },
    },
  });
  assert.equal(badAppearance.status, 200, 'appearance saves safe defaults');
  assert.deepEqual(badAppearance.data.appearance, {
    theme: 'midnight',
    customUrl: '',
    dim: 80,
  });

  const savedAppearance = await apiFetch(base, '/api/account/appearance', {
    method: 'PUT',
    cookie: owner,
    body: {
      appearance: { theme: 'aurora', customUrl: 'https://example.com/bg.jpg', dim: 55 },
    },
  });
  assert.equal(savedAppearance.status, 200, 'a theme can be saved to the account');
  assert.equal(savedAppearance.data.appearance.theme, 'aurora');
  const appearanceBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.deepEqual(
    appearanceBoot.data.appearance,
    { theme: 'aurora', customUrl: 'https://example.com/bg.jpg', dim: 55 },
    'the saved appearance comes back on bootstrap',
  );
  const memberAppearanceBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(memberAppearanceBoot.data.appearance, null, 'appearance belongs to one account');
  const noAppearanceAuth = await apiFetch(base, '/api/account/appearance', {
    method: 'PUT',
    body: { appearance: { theme: 'ocean', customUrl: '', dim: 30 } },
  });
  assert.equal(noAppearanceAuth.status, 401, 'appearance needs sign-in');

  const extraGuildCreate = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Rail Folder Test' },
  });
  assert.equal(extraGuildCreate.status, 201, 'a second server was made for the rail');
  const extraGuild = extraGuildCreate.data.guild;
  const folderId = crypto.randomUUID();
  const layoutSave = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    cookie: owner,
    body: {
      serverLayout: {
        items: [
          { type: 'folder', id: folderId, name: 'Work', color: '#3ba55d', guildIds: [guild.id] },
          { type: 'guild', id: extraGuild.id },
        ],
      },
    },
  });
  assert.equal(layoutSave.status, 200, `save server layout: ${JSON.stringify(layoutSave.data)}`);
  assert.equal(layoutSave.data.serverLayout.items[0]?.type, 'folder');
  assert.equal(layoutSave.data.serverLayout.items[0]?.guildIds?.[0], guild.id);
  const layoutBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.deepEqual(
    layoutBoot.data.serverLayout,
    layoutSave.data.serverLayout,
    'server folders and order come back on bootstrap',
  );
  const memberLayoutBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(memberLayoutBoot.data.serverLayout, null, 'server layout belongs to one account');

  const dirtyLayout = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    cookie: owner,
    body: {
      serverLayout: {
        items: [
          {
            type: 'folder',
            id: 'not-a-uuid',
            name: '  Work\troom  ',
            color: 'red',
            guildIds: [guild.id, '00000000-0000-4000-8000-000000000000'],
          },
          { type: 'guild', id: guild.id },
          { type: 'guild', id: extraGuild.id },
        ],
      },
    },
  });
  assert.equal(dirtyLayout.status, 200, 'a dirty layout is cleaned, not stored raw');
  const cleanItems = dirtyLayout.data.serverLayout.items;
  assert.equal(cleanItems.length, 2, 'the duplicate server and unknown id are gone');
  assert.match(cleanItems[0].id, /^[0-9a-f-]{36}$/, 'a bad folder id is replaced');
  assert.equal(cleanItems[0].name, 'Work room', 'folder name is cleaned');
  assert.equal(cleanItems[0].color, '#5865f2', 'a bad folder colour gets the default');
  assert.deepEqual(cleanItems[0].guildIds, [guild.id], 'only a real member server stays in the folder');
  assert.equal(cleanItems[1].id, extraGuild.id);
  const badLayout = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    cookie: owner,
    body: { serverLayout: 'nope' },
  });
  assert.equal(badLayout.status, 400, 'a non-object layout is refused');
  const noLayoutAuth = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    body: { serverLayout: { items: [] } },
  });
  assert.equal(noLayoutAuth.status, 401, 'a server layout needs sign-in');

  const exported = await apiFetch(base, '/api/account/export', { cookie: owner });
  assert.equal(exported.status, 200, 'the account export answers');
  assert.equal(exported.data?.profile?.appearance?.theme, 'aurora', 'the export keeps the saved theme');
  assert.equal(exported.data?.profile?.appearance?.dim, 55, 'the export keeps the saved dim level');
  const exportedLayout = exported.data?.profile?.serverLayout?.items ?? [];
  assert.equal(exportedLayout[0]?.type, 'folder', 'the export keeps the server folder');
  assert.equal(exportedLayout[0]?.name, 'Work room');
  assert.deepEqual(exportedLayout[0]?.guildIds, [guild.id], 'the exported folder keeps its server');
  assert.equal(exportedLayout[1]?.id, extraGuild.id, 'the exported layout keeps the server order');

  const analyticsTag =
    '<script defer src="https://stats.pastesite.com/script.js" data-website-id="071867d9-8de3-4ec1-8593-5a9db9e37913"></script>';
  const landingResponse = await fetch(`${base}/`);
  const landingHtml = await landingResponse.text();
  assert.ok(landingHtml.includes(analyticsTag), 'the landing page loads the Umami script');
  const cspHeader = landingResponse.headers.get('content-security-policy') ?? '';
  assert.match(cspHeader, /script-src[^;]*https:\/\/stats\.pastesite\.com/, 'CSP allows the Umami script');
  assert.match(cspHeader, /connect-src[^;]*https:\/\/stats\.pastesite\.com/, 'CSP allows Umami to send events');
  assert.ok(
    !/no tracking/i.test(landingHtml),
    'the landing page no longer claims there is no analytics at all',
  );
  const appShellResponse = await fetch(`${base}/app`);
  const appShellHtml = await appShellResponse.text();
  assert.ok(appShellHtml.includes(analyticsTag), 'the app shell loads the Umami script');
  const faqResponse = await fetch(`${base}/faq`);
  const faqHtml = await faqResponse.text();
  assert.ok(faqHtml.includes(analyticsTag), 'the FAQ page loads the Umami script');
  assert.match(faqHtml, /Umami analytics from stats\.pastesite\.com/, 'the FAQ names the analytics service');
  const privacyShell = await fetch(`${base}/privacy`);
  const privacyHtml = await privacyShell.text();
  assert.ok(privacyHtml.includes(analyticsTag), 'the legal pages load the Umami script');

  /* --------------------------------------------------------- public pages */

  for (const pathname of ['/support', '/plans', '/pricing', '/donate']) {
    const response = await fetch(`${base}${pathname}`);
    assert.equal(response.status, 200, `${pathname} answers`);
    assert.match(await response.text(), /<div id="root">/, `${pathname} is the app shell`);
  }

  const importResponse = await fetch(`${base}/import`);
  assert.equal(importResponse.status, 200, 'the import page answers');
  const importHtml = await importResponse.text();
  assert.match(importHtml, /Move a Discord server to Cove/);
  assert.match(importHtml, /The server name and icon/, 'the import page says the icon comes over');
  assert.ok(
    importHtml.includes(`<link rel="canonical" href="${base}/import" />`),
    'the import page has its own canonical address',
  );
}

test('server features', ALLOWED ? {} : { skip: SKIP }, async (t) => {
  await runTest(t);
});
