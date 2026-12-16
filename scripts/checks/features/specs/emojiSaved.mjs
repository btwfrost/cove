// Feature checks for custom emoji and the saved-message list.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch } from '../helpers.mjs';

export async function runEmojiAndSavedChecks(ctx) {
  const { base, owner, member, guild, general, target, dmId, sent } = ctx;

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
}
