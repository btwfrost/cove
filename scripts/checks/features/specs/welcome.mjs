// Feature checks for the server welcome screen.
import assert from 'node:assert/strict';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runWelcomeChecks(ctx) {
  const { base, owner, ownerId, password, hashPassword } = ctx;
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const fresh = await createUserWithSession(ctx.db, hashPassword(password), 'welcome_member');
  const member = fresh.cookie;
  const made = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Welcome Lab', iconColor: '#5865f2' },
  });
  assert.equal(made.status, 201, `create welcome guild: ${JSON.stringify(made.data)}`);
  const guild = made.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the welcome server has a text channel');
  const voice = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Lobby', type: 'voice' },
  });
  assert.equal(voice.status, 201, `make voice channel: ${JSON.stringify(voice.data)}`);
  const lobby = voice.data.channel;
  const other = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Other Welcome Lab', iconColor: '#3ee0bb' },
  });
  assert.equal(other.status, 201, 'create a second guild for cross-server checks');
  const otherGuild = other.data.guild;

  let invite = guild.inviteCode;
  if (!invite) {
    const madeInvite = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    invite = madeInvite.data.invite.code;
  }
  const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: member });
  assert.equal(joined.status, 200, `member joins: ${JSON.stringify(joined.data)}`);

  // Disabled by default for members.
  const before = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, { cookie: member });
  assert.equal(before.status, 200);
  assert.equal(before.data.enabled, false);
  assert.deepEqual(before.data.channels, []);

  const denied = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, {
    method: 'PUT',
    cookie: member,
    body: { enabled: true, description: 'Hi', channels: [] },
  });
  assert.equal(denied.status, 403, 'plain members cannot change the welcome screen');

  const empty = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, {
    method: 'PUT',
    cookie: owner,
    body: { enabled: true, description: '  ', channels: [] },
  });
  assert.equal(empty.status, 400, 'an enabled welcome screen needs a description or a channel');

  const alien = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, {
    method: 'PUT',
    cookie: owner,
    body: {
      enabled: true,
      description: 'Hello',
      channels: [{ channelId: otherGuild.channels[0].id, description: 'nope' }],
    },
  });
  assert.equal(alien.status, 400, 'channels from another server are refused');

  const tooMany = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, {
    method: 'PUT',
    cookie: owner,
    body: {
      enabled: true,
      description: 'Hello',
      channels: Array.from({ length: 9 }, () => ({ channelId: general.id, description: '' })),
    },
  });
  assert.equal(tooMany.status, 400, 'up to eight channels can be featured');

  const saved = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, {
    method: 'PUT',
    cookie: owner,
    body: {
      enabled: true,
      description: '  A quiet place to talk about ships.\nBring questions.  ',
      channels: [
        { channelId: lobby.id, description: 'Join the call' },
        { channelId: general.id, description: 'Say hello' },
      ],
    },
  });
  assert.equal(saved.status, 200, `save welcome: ${JSON.stringify(saved.data)}`);
  assert.equal(saved.data.enabled, true);
  assert.equal(saved.data.description, 'A quiet place to talk about ships.\nBring questions.');
  assert.deepEqual(
    saved.data.channels.map((channel) => [channel.id, channel.description]),
    [
      [lobby.id, 'Join the call'],
      [general.id, 'Say hello'],
    ],
    'the featured channels keep their order and notes',
  );

  const asMember = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, { cookie: member });
  assert.equal(asMember.status, 200);
  assert.equal(asMember.data.enabled, true);
  assert.equal(asMember.data.channels.length, 2, 'members see the configured channels');
  assert.equal(asMember.data.channels[0].name, 'Lobby');
  assert.equal(asMember.data.channels[1].description, 'Say hello');
  assert.equal(asMember.data.canEdit, false, 'members cannot edit the welcome screen');

  const audit = await ctx.db.one(
    "SELECT * FROM guild_audit WHERE guild_id = $1 AND action = 'welcome_update' ORDER BY created_at DESC LIMIT 1",
    [guild.id],
  );
  assert.ok(audit, 'the welcome update lands in the audit log');

  // Turn it off: members no longer get the welcome data.
  const off = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, {
    method: 'PUT',
    cookie: owner,
    body: { enabled: false, description: 'Later', channels: [] },
  });
  assert.equal(off.status, 200);
  const after = await apiFetch(base, `/api/guilds/${guild.id}/welcome`, { cookie: member });
  assert.equal(after.data.enabled, false);
  assert.deepEqual(after.data.channels, [], 'disabled welcome screens hide their channels');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
  await apiFetch(base, `/api/guilds/${otherGuild.id}`, { method: 'DELETE', cookie: owner });
}
