// Feature checks for server creation, invites, templates, categories and welcome messages.
import assert from 'node:assert/strict';
import { apiFetch } from '../helpers.mjs';

export async function runGuildAndTemplateChecks(ctx) {
  const { base, db, owner, member, memberId } = ctx;

  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Feature Test', iconColor: '#3ee0bb' },
  });
  assert.ok([200, 201].includes(created.status), `create guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const welcome = guild.channels.find((channel) => channel.name === 'welcome');
  const general = guild.channels.find((channel) => channel.name === 'general');
  ctx.guild = guild;
  ctx.general = general;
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
}
