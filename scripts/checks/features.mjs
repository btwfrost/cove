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
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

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

async function runTest(t) {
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
}

test('server features', ALLOWED ? {} : { skip: SKIP }, async (t) => {
  await runTest(t);
});
