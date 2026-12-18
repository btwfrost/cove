// Feature checks for mentions, reply alerts, hidden channels and notification choices.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch } from '../helpers.mjs';

export async function runMentionAndNoticeChecks(ctx) {
  const { base, db, owner, member, ownerId, memberId, guild, general } = ctx;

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

  // Mentions-only and a timed mute store an end time. An expired row is
  // ignored, and the reset call removes a channel override.
  const timedPref = await apiFetch(base, '/api/notification-prefs', {
    method: 'PUT',
    cookie: member,
    body: { guildId: guild.id, channelId: general.id, level: 'mentions', durationMinutes: 60 },
  });
  assert.equal(timedPref.status, 200, `timed pref: ${JSON.stringify(timedPref.data)}`);
  assert.equal(timedPref.data.level, 'mentions');
  assert.ok(Number(timedPref.data.expiresAt) > Date.now(), 'a timed mute gets an end time');
  const beforeExpiry = await apiFetch(base, '/api/notification-prefs', { cookie: member });
  const activeRow = beforeExpiry.data.levels.find(
    (row) => row.guildId === guild.id && row.channelId === general.id,
  );
  assert.equal(activeRow?.level, 'mentions');
  assert.equal(activeRow?.expiresAt, timedPref.data.expiresAt, 'the end time is listed');
  const badDuration = await apiFetch(base, '/api/notification-prefs', {
    method: 'PUT',
    cookie: member,
    body: { guildId: guild.id, channelId: general.id, level: 'none', durationMinutes: 0 },
  });
  assert.equal(badDuration.status, 400, 'a bad mute time is refused');
  await db.run(
    "UPDATE notification_prefs SET expires_at = $1 WHERE user_id = $2 AND guild_id = $3 AND channel_id = $4",
    [Date.now() - 1000, memberId, guild.id, general.id],
  );
  const expired = await apiFetch(base, '/api/notification-prefs', { cookie: member });
  assert.ok(
    !expired.data.levels.some((row) => row.channelId === general.id),
    'an expired override is not listed',
  );
  const resetPref = await apiFetch(
    base,
    `/api/notification-prefs?guildId=${guild.id}&channelId=${general.id}`,
    { method: 'DELETE', cookie: member },
  );
  assert.equal(resetPref.status, 200, `reset pref: ${JSON.stringify(resetPref.data)}`);
  const afterReset = await apiFetch(base, '/api/notification-prefs', { cookie: member });
  assert.equal(afterReset.data.levels.length, 0, 'the reset removes the saved override');

  // A timed server mute is also carried in bootstrap with its end time so an
  // open tab can fall back without a reload.
  const timedServer = await apiFetch(base, '/api/notification-prefs', {
    method: 'PUT',
    cookie: member,
    body: { guildId: guild.id, level: 'none', durationMinutes: 60 },
  });
  assert.equal(timedServer.status, 200);
  const bootTimed = await apiFetch(base, '/api/bootstrap?messages=0', { cookie: member });
  assert.equal(bootTimed.status, 200);
  assert.equal(bootTimed.data.notificationPrefs?.guilds?.[guild.id], 'none');
  assert.equal(
    bootTimed.data.notificationPrefs?.expires?.[guild.id],
    timedServer.data.expiresAt,
    'bootstrap carries the server mute end time',
  );
  await apiFetch(base, `/api/notification-prefs?guildId=${guild.id}`, {
    method: 'DELETE',
    cookie: member,
  });
}
