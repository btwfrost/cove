// Feature checks for incoming webhooks, embeds and bot embeds.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, createUserWithSession, upload } from '../helpers.mjs';

export async function runWebhookEmbedChecks(ctx) {
  const { base, owner, ownerId, password, hashPassword } = ctx;
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const fresh = await createUserWithSession(ctx.db, hashPassword(password), 'webhook_member');
  const member = fresh.cookie;
  const made = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Webhook Lab', iconColor: '#5865f2' },
  });
  assert.equal(made.status, 201, `create webhook guild: ${JSON.stringify(made.data)}`);
  const guild = made.data.guild;
  const general = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(general, 'the webhook server has a text channel');
  const voice = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Quiet Room', type: 'voice' },
  });
  assert.equal(voice.status, 201);
  const voiceChannel = voice.data.channel;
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
  assert.equal(joined.status, 200, `member joins webhook guild: ${JSON.stringify(joined.data)}`);

  async function postWebhook(pathname, body) {
    const response = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: response.status, data };
  }

  // Only staff can manage webhooks.
  const memberList = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, { cookie: member });
  assert.equal(memberList.status, 403, 'plain members cannot list webhooks');
  const memberCreate = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, {
    method: 'POST',
    cookie: member,
    body: { name: 'Nope', channelId: general.id },
  });
  assert.equal(memberCreate.status, 403, 'plain members cannot create webhooks');

  const badChannel = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Voice Hook', channelId: voiceChannel.id },
  });
  assert.equal(badChannel.status, 400, 'webhooks only post in text channels');
  const noName = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, {
    method: 'POST',
    cookie: owner,
    body: { name: '   ', channelId: general.id },
  });
  assert.equal(noName.status, 400, 'a webhook needs a name');

  const createdRes = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Build Monitor', channelId: general.id },
  });
  assert.equal(createdRes.status, 201, `create webhook: ${JSON.stringify(createdRes.data)}`);
  const created = createdRes.data;
  assert.equal(created.webhook.name, 'Build Monitor');
  assert.equal(created.webhook.channelId, general.id);
  assert.match(created.url, /^\/api\/webhooks\/[0-9a-f-]{36}\/[A-Za-z0-9_-]{24,}$/);

  const listed = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, { cookie: owner });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.webhooks.length, 1);
  assert.equal(listed.data.webhooks[0].channelName, 'general');
  assert.ok(!JSON.stringify(listed.data).includes('token'), 'the token is never listed');

  // Post content, an embed and a username/avatar override.
  const embed = {
    title: 'Build #42 passed',
    description: 'All **checks** are green.',
    color: '#3EE0BB',
    url: 'https://example.com/builds/42',
    author: { name: 'CI Robot', url: 'https://example.com', icon_url: 'https://example.com/icon.png' },
    footer: { text: 'Cove CI', icon_url: 'https://example.com/footer.png' },
    image: { url: 'https://example.com/chart.png' },
    thumbnail: { url: 'https://example.com/thumb.png' },
    fields: [
      { name: 'Branch', value: 'main', inline: true },
      { name: 'Commit', value: 'abc123', inline: true },
    ],
    timestamp: '2026-12-18T10:00:00.000Z',
  };
  const posted = await postWebhook(created.url, {
    content: 'The build is live.',
    username: 'Deploy Bot',
    avatar_url: 'https://example.com/avatar.png',
    embeds: [embed],
  });
  assert.equal(posted.status, 201, `execute webhook: ${JSON.stringify(posted.data)}`);
  const message = posted.data.message;
  assert.equal(message.content, 'The build is live.');
  assert.equal(message.webhook.name, 'Deploy Bot');
  assert.equal(message.webhook.avatarUrl, 'https://example.com/avatar.png');
  assert.equal(message.authorId, ownerId, 'the webhook acts as its maker');
  assert.equal(message.embeds.length, 1);
  assert.equal(message.embeds[0].title, 'Build #42 passed');
  assert.equal(message.embeds[0].color, '#3ee0bb');
  assert.equal(message.embeds[0].author.iconUrl, 'https://example.com/icon.png');
  assert.equal(message.embeds[0].footer.iconUrl, 'https://example.com/footer.png');
  assert.equal(message.embeds[0].image, 'https://example.com/chart.png');
  assert.equal(message.embeds[0].thumbnail, 'https://example.com/thumb.png');
  assert.deepEqual(message.embeds[0].fields, [
    { name: 'Branch', value: 'main', inline: true },
    { name: 'Commit', value: 'abc123', inline: true },
  ]);

  const history = await apiFetch(base, `/api/channels/${general.id}/messages`, { cookie: member });
  assert.equal(history.status, 200);
  const stored = history.data.messages.find((entry) => entry.id === message.id);
  assert.ok(stored, 'the webhook message is in channel history');
  assert.equal(stored.embeds[0].title, 'Build #42 passed');
  assert.equal(stored.webhook.name, 'Deploy Bot');

  // Unsafe URLs are dropped, and bad payloads are refused.
  const unsafe = await postWebhook(created.url, {
    embeds: [
      {
        title: 'Only title survives',
        url: 'javascript:alert(1)',
        image: { url: 'data:text/html,boom' },
        author: { name: 'Bad', icon_url: 'ftp://example.com/x.png' },
        fields: [{ name: 'Empty', value: '   ' }],
      },
    ],
  });
  assert.equal(unsafe.status, 201, `unsafe embed still posts safely: ${JSON.stringify(unsafe.data)}`);
  const clean = unsafe.data.message.embeds[0];
  assert.equal(clean.title, 'Only title survives');
  assert.equal(clean.url, undefined, 'javascript links are dropped');
  assert.equal(clean.image, undefined, 'data image URLs are dropped');
  assert.equal(clean.author.iconUrl, undefined, 'non-http icons are dropped');
  assert.equal(clean.fields, undefined, 'empty fields are dropped');
  assert.ok(!JSON.stringify(unsafe.data).includes('javascript:'), 'no unsafe link survives');

  const empty = await postWebhook(created.url, { content: '   ' });
  assert.equal(empty.status, 400, 'a webhook post needs content or an embed');
  const tooMany = await postWebhook(created.url, {
    embeds: Array.from({ length: 11 }, () => ({ title: 'x' })),
  });
  assert.equal(tooMany.status, 400, 'a webhook post allows up to ten embeds');
  const badToken = await postWebhook(created.url.replace(/[^/]+$/, 'not-the-real-token-at-all'), {
    content: 'nope',
  });
  assert.equal(badToken.status, 404, 'a bad webhook token is refused');

  // Pings need the mention permission, which the owner has.
  const mention = await postWebhook(created.url, { content: 'Hello @everyone' });
  assert.equal(mention.status, 201, 'the owner-made webhook may ping everyone');

  // The webhook URL can edit and delete only its own messages.
  const reacted = await apiFetch(base, `/api/messages/${mention.data.message.id}/reactions`, {
    method: 'POST',
    cookie: owner,
    body: { emoji: '👍' },
  });
  assert.equal(reacted.status, 200, `react to webhook message: ${JSON.stringify(reacted.data)}`);
  const pinned = await apiFetch(base, `/api/messages/${mention.data.message.id}/pin`, {
    method: 'PUT',
    cookie: owner,
  });
  assert.equal(pinned.status, 200, `pin webhook message: ${JSON.stringify(pinned.data)}`);
  const edited = await apiFetch(
    base,
    `${created.url}/messages/${mention.data.message.id}`,
    {
      method: 'PATCH',
      cookie: undefined,
      body: { content: 'Webhook edited text', embeds: [{ title: 'Edited card' }] },
    },
  );
  assert.equal(edited.status, 200, `webhook edit: ${JSON.stringify(edited.data)}`);
  assert.equal(edited.data.message.content, 'Webhook edited text');
  assert.equal(edited.data.message.embeds[0].title, 'Edited card');
  assert.ok(Number(edited.data.message.editedAt) > 0, 'the edited message has a timestamp');
  assert.ok(
    edited.data.message.reactions['👍']?.includes(ownerId),
    'a webhook edit keeps the reactions on the message',
  );
  assert.equal(edited.data.message.pinned, true, 'a webhook edit keeps the pin state');
  const otherHookRes = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Other Hook', channelId: general.id },
  });
  assert.equal(otherHookRes.status, 201);
  const foreignPost = await postWebhook(otherHookRes.data.url, { content: 'Other hook post' });
  assert.equal(foreignPost.status, 201);
  const foreignEdit = await apiFetch(
    base,
    `${created.url}/messages/${foreignPost.data.message.id}`,
    { method: 'PATCH', body: { content: 'Hijack' } },
  );
  assert.equal(foreignEdit.status, 404, 'a webhook cannot edit another webhook message');
  const otherRemoved = await apiFetch(
    base,
    `/api/guilds/${guild.id}/webhooks/${otherHookRes.data.webhook.id}`,
    { method: 'DELETE', cookie: owner },
  );
  assert.equal(otherRemoved.status, 200);
  const badEditToken = await apiFetch(
    base,
    `${created.url.replace(/[^/]+$/, 'bad-token-value-not-valid-anywhere')}/messages/${mention.data.message.id}`,
    { method: 'PATCH', body: { content: 'Nope' } },
  );
  assert.equal(badEditToken.status, 404, 'a bad webhook token cannot edit');
  const emptyEdit = await apiFetch(
    base,
    `${created.url}/messages/${mention.data.message.id}`,
    { method: 'PATCH', body: { content: '', embeds: [] } },
  );
  assert.equal(emptyEdit.status, 400, 'an edit needs text or an embed');

  // A timed-out maker or owner cannot post through a webhook.
  await ctx.db.run(
    'INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at) VALUES ($1, $2, $3, $4, $5)',
    [guild.id, ownerId, Date.now() + 60_000, ownerId, Date.now()],
  );
  const timedOut = await postWebhook(created.url, { content: 'timeout bypass' });
  assert.equal(timedOut.status, 403, 'a timed-out webhook actor is refused');
  assert.match(String(timedOut.data?.error ?? ''), /timed out/i);
  await ctx.db.run('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [
    guild.id,
    ownerId,
  ]);

  // Rotate: old URL dies, new URL works.
  const rotated = await apiFetch(base, `/api/guilds/${guild.id}/webhooks/${created.webhook.id}/rotate`, {
    method: 'POST',
    cookie: owner,
    body: {},
  });
  assert.equal(rotated.status, 200, `rotate: ${JSON.stringify(rotated.data)}`);
  assert.notEqual(rotated.data.url, created.url);
  const oldUrl = await postWebhook(created.url, { content: 'old token' });
  assert.equal(oldUrl.status, 404, 'the old webhook URL stops working');
  const newUrl = await postWebhook(rotated.data.url, { content: 'new token works' });
  assert.equal(newUrl.status, 201, 'the rotated webhook URL works');
  const removedMessage = await apiFetch(
    base,
    `${rotated.data.url}/messages/${newUrl.data.message.id}`,
    { method: 'DELETE' },
  );
  assert.equal(removedMessage.status, 200, `webhook delete: ${JSON.stringify(removedMessage.data)}`);
  const secondDelete = await apiFetch(
    base,
    `${rotated.data.url}/messages/${newUrl.data.message.id}`,
    { method: 'DELETE' },
  );
  assert.equal(secondDelete.status, 404, 'a deleted webhook message cannot be deleted again');
  const afterWebhookDeleteHistory = await apiFetch(
    base,
    `/api/channels/${general.id}/messages`,
    { cookie: owner },
  );
  assert.ok(
    !afterWebhookDeleteHistory.data.messages.some((entry) => entry.id === newUrl.data.message.id),
    'the webhook-deleted message leaves history',
  );

  // Bot token messages accept embeds too.
  const stamp = Date.now().toString(36);
  const botRes = await apiFetch(base, '/api/bots', {
    method: 'POST',
    cookie: owner,
    body: {
      name: 'Embed Bot',
      username: `embedbot_${stamp}`.slice(0, 24),
      scopes: 'read,write',
    },
  });
  assert.equal(botRes.status, 201, `create bot: ${JSON.stringify(botRes.data)}`);
  const bot = botRes.data.bot;
  const botToken = botRes.data.token;
  const added = await apiFetch(base, `/api/bots/${bot.id}/servers`, {
    method: 'POST',
    cookie: owner,
    body: { guildId: guild.id },
  });
  assert.equal(added.status, 200, `add bot: ${JSON.stringify(added.data)}`);
  const botPost = await fetch(`${base}/api/bot/channels/${general.id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      content: '',
      embeds: [{ title: 'Bot status', description: 'Online.', color: 0x5865f2 }],
    }),
  });
  assert.equal(botPost.status, 201, `bot embed message: ${await botPost.clone().text()}`);
  const botMessage = (await botPost.json()).message;
  assert.equal(botMessage.content, '');
  assert.equal(botMessage.embeds[0].title, 'Bot status');
  assert.equal(botMessage.embeds[0].color, '#5865f2');
  const botRead = await fetch(`${base}/api/bot/channels/${general.id}/messages`, {
    headers: { authorization: `Bearer ${botToken}` },
  });
  assert.equal(botRead.status, 200);
  const botHistory = await botRead.json();
  const readBack = botHistory.messages.find((entry) => entry.id === botMessage.id);
  assert.ok(readBack, 'the bot reads its embed message back');
  assert.equal(readBack.embeds[0].title, 'Bot status');
  const botEmpty = await fetch(`${base}/api/bot/channels/${general.id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content: '', embeds: [] }),
  });
  assert.equal(botEmpty.status, 400, 'a bot message still needs content or an embed');

  // Delete: the URL stops working and the list empties.
  // Forwarding copies a message into another text channel and records the
  // source. It needs access to both channels and send rights in the target.
  const forwardChannelRes = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Forward Room', type: 'text' },
  });
  assert.equal(forwardChannelRes.status, 201);
  const forwardChannel = forwardChannelRes.data.channel;
  const source = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Forward this note', id: crypto.randomUUID() },
  });
  assert.equal(source.status, 201);
  const forwarded = await apiFetch(
    base,
    `/api/messages/${source.data.message.id}/forward`,
    { method: 'POST', cookie: member, body: { channelId: forwardChannel.id } },
  );
  assert.equal(forwarded.status, 201, `forward: ${JSON.stringify(forwarded.data)}`);
  assert.equal(forwarded.data.message.channelId, forwardChannel.id);
  assert.equal(forwarded.data.message.content, 'Forward this note');
  assert.equal(forwarded.data.message.forwardedFrom.channelId, general.id);
  assert.equal(forwarded.data.message.forwardedFrom.channelName, 'general');
  assert.equal(forwarded.data.message.forwardedFrom.guildId, guild.id);
  assert.equal(forwarded.data.message.forwardedFrom.guildName, 'Webhook Lab');
  assert.equal(forwarded.data.message.forwardedFrom.authorId, fresh.id);
  const forwardHistory = await apiFetch(base, `/api/channels/${forwardChannel.id}/messages`, {
    cookie: member,
  });
  assert.ok(
    forwardHistory.data.messages.some(
      (entry) =>
        entry.id === forwarded.data.message.id && entry.forwardedFrom?.channelId === general.id,
    ),
    'history keeps the forward source',
  );
  const forwardToVoice = await apiFetch(
    base,
    `/api/messages/${source.data.message.id}/forward`,
    { method: 'POST', cookie: owner, body: { channelId: voiceChannel.id } },
  );
  assert.equal(forwardToVoice.status, 400, 'a forward needs a text channel');
  const noSendChannel = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Read Only', type: 'text' },
  });
  assert.equal(noSendChannel.status, 201);
  await apiFetch(base, `/api/channels/${noSendChannel.data.channel.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['sendMessages'] },
  });
  const blockedForward = await apiFetch(
    base,
    `/api/messages/${source.data.message.id}/forward`,
    { method: 'POST', cookie: member, body: { channelId: noSendChannel.data.channel.id } },
  );
  assert.equal(blockedForward.status, 403, 'a member cannot forward into a read-only channel');
  const hiddenSource = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Private Notes', type: 'text' },
  });
  assert.equal(hiddenSource.status, 201);
  const fileId = await upload(base, member, {
    name: 'forward.png',
    mime: 'image/png',
    bytes: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  });
  const secret = await apiFetch(base, `/api/channels/${hiddenSource.data.channel.id}/messages`, {
    method: 'POST',
    cookie: member,
    body: { content: 'Private thing', id: crypto.randomUUID(), mediaIds: [fileId] },
  });
  assert.equal(secret.status, 201, `secret file message: ${JSON.stringify(secret.data)}`);
  await apiFetch(base, `/api/channels/${hiddenSource.data.channel.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: 'member', allow: [], deny: ['viewChannel'] },
  });
  const blockedSource = await apiFetch(base, `/api/messages/${secret.data.message.id}/forward`, {
    method: 'POST',
    cookie: member,
    body: { channelId: forwardChannel.id },
  });
  assert.equal(blockedSource.status, 404, 'a member cannot forward a message from a hidden channel');
  const forwardedFile = await apiFetch(base, `/api/messages/${secret.data.message.id}/forward`, {
    method: 'POST',
    cookie: owner,
    body: { channelId: forwardChannel.id },
  });
  assert.equal(forwardedFile.status, 201, `forward file: ${JSON.stringify(forwardedFile.data)}`);
  const targetFileRead = await fetch(`${base}/api/media/${fileId}`, {
    headers: { cookie: member },
  });
  assert.equal(
    targetFileRead.status,
    200,
    'a target viewer can open a file in a forwarded message when the source is hidden',
  );

  const removed = await apiFetch(base, `/api/guilds/${guild.id}/webhooks/${created.webhook.id}`, {
    method: 'DELETE',
    cookie: owner,
  });
  assert.equal(removed.status, 200);
  const afterDelete = await postWebhook(rotated.data.url, { content: 'gone' });
  assert.equal(afterDelete.status, 404, 'a deleted webhook stops working');
  const finalList = await apiFetch(base, `/api/guilds/${guild.id}/webhooks`, { cookie: owner });
  assert.deepEqual(finalList.data.webhooks, []);

  const audit = await ctx.db.all(
    "SELECT action FROM guild_audit WHERE guild_id = $1 AND action LIKE 'webhook_%' ORDER BY created_at",
    [guild.id],
  );
  const actions = new Set(audit.map((row) => row.action));
  assert.ok(actions.has('webhook_create'), 'webhook create is audited');
  assert.ok(actions.has('webhook_token'), 'webhook rotate is audited');
  assert.ok(actions.has('webhook_delete'), 'webhook delete is audited');

  await apiFetch(base, `/api/bots/${bot.id}`, { method: 'DELETE', cookie: owner });
  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
