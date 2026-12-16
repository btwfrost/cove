// Feature checks for replies, pin flags, hangouts and direct-message previews.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, upload } from '../helpers.mjs';

export async function runReplyHangoutDmChecks(ctx) {
  const { base, db, owner, member, ownerId, memberId, now, general, target } = ctx;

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
  ctx.hangoutId = hangoutId;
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
  ctx.dmId = dmId;
  const sent = await apiFetch(base, `/api/dms/${dmId}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Hello from the feature test.', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(sent.status), `dm: ${JSON.stringify(sent.data)}`);
  ctx.sent = sent;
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
}
