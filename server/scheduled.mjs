// Sends messages that people wrote earlier for a later time.
//
// Each due row is claimed with DELETE ... RETURNING, so two regions can never
// send the same message twice. Permissions, blocks, timeouts, `@everyone`,
// new-member pause and slow mode are checked again at send time, using the
// same delivery helpers as live messages. A person who lost access does not
// get the message delivered, and a channel guard that is still active moves
// the message forward instead of skipping it.
import crypto from 'node:crypto';
import { one, run } from './db.mjs';
import { suspensionActive } from './suspension.mjs';
import { isBlockedEither } from './friends.mjs';
import { channelAccess } from './perms.mjs';
import { broadcastChannel } from './hub.mjs';
import { needsScreening } from './screening.mjs';
import { bumpOnce } from './metrics.mjs';
import { take, waitSeconds } from './rate.mjs';
import {
  dmForUser,
  otherMember,
  shapeDmMessage,
} from './dm.mjs';
import { publicUser } from './public.mjs';
import { canPingEveryone, deliverChannelMentions } from './channelDelivery.mjs';
import { deliverDmMessage } from './dmDelivery.mjs';
import { enforceAutoMod } from './automod.mjs';

let timer = null;

function messageShape(row) {
  return {
    id: row.id,
    channelId: row.channel_id,
    authorId: row.author_id,
    content: row.content,
    createdAt: row.created_at,
    editedAt: null,
    reactions: {},
    replyTo: null,
    replyCount: 0,
    pinned: false,
    attachments: [],
    mediaUrl: null,
    mediaType: null,
    mediaName: null,
    mediaSize: null,
  };
}

async function defer(item, delayMs) {
  await run(
    `INSERT INTO scheduled_messages (id, user_id, scope, target_id, content, send_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING`,
    [
      item.id,
      item.user_id,
      item.scope,
      item.target_id,
      item.content,
      Date.now() + Math.max(250, delayMs),
      item.created_at,
    ],
  );
}

/** True when the message should be deferred because a channel guard is open. */
async function deferForChannelGuard(item, user, channel) {
  const content = String(item.content ?? '');
  const timeout = await one(
    'SELECT 1 AS ok FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 AND until > $3',
    [channel.guild_id, user.id, Date.now()],
  );
  if (timeout) return true;
  const send = await channelAccess(channel.id, channel.guild_id, user.id, 'sendMessages');
  if (!send.ok) return true;
  if (/@(everyone|here)\b/i.test(content) && !canPingEveryone(send.bits ?? 0)) {
    console.warn(`[scheduled] dropped ${item.id}: author cannot ping everyone`);
    return true;
  }

  // New members of a listed server wait five seconds between messages.
  const member = await one(
    `SELECT gm.joined_at, gm.role, g.listed
       FROM guild_members gm JOIN guilds g ON g.id = gm.guild_id
      WHERE gm.guild_id = $1 AND gm.user_id = $2`,
    [channel.guild_id, user.id],
  );
  if (!member) return true;
  const isBot = user.is_bot === true || user.isBot === true;
  const newMember =
    !isBot &&
    member.listed === true &&
    member.role === 'member' &&
    Date.now() - Number(member.joined_at) < 15 * 60_000;
  if (newMember) {
    const key = `new-member:${user.id}:${channel.guild_id}`;
    const wait = waitSeconds(key);
    if (wait > 0 || !take(key, 1, 5000)) {
      await defer(item, Math.max(1, wait || waitSeconds(key)) * 1000);
      return true;
    }
  }

  // Slow mode uses the same one-per-window key as a live message. If the
  // window is still open the message moves to when it ends.
  const slowmode = Number(channel.slowmode_seconds ?? 0);
  if (slowmode > 0) {
    const key = `slow:${user.id}:${channel.id}`;
    const wait = waitSeconds(key);
    if (wait > 0 || !take(key, 1, slowmode * 1000)) {
      await defer(item, Math.max(1, wait || waitSeconds(key)) * 1000);
      return true;
    }
  }
  return false;
}

async function deliverChannel(item, user) {
  const channel = await one('SELECT * FROM channels WHERE id = $1', [item.target_id]);
  if (!channel || channel.type !== 'text') return;
  const [view, send] = await Promise.all([
    channelAccess(channel.id, channel.guild_id, user.id, 'viewChannel'),
    channelAccess(channel.id, channel.guild_id, user.id, 'sendMessages'),
  ]);
  if (!view.ok || !send.ok) return;
  // Rules accepted when the message was scheduled may have changed since.
  if (await needsScreening(channel.guild_id, user.id)) {
    console.warn(`[scheduled] dropped ${item.id}: member has not accepted the current rules`);
    return;
  }
  const verdict = await enforceAutoMod({ channel, user, content: item.content });
  if (verdict) {
    console.warn(`[scheduled] dropped ${item.id}: ${verdict.error}`);
    return;
  }
  if (await deferForChannelGuard(item, user, channel)) return;

  const id = crypto.randomUUID();
  const at = Date.now();
  const row = {
    id,
    channel_id: channel.id,
    author_id: user.id,
    content: item.content,
    created_at: at,
  };
  await run(
    'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
    [row.id, row.channel_id, row.author_id, row.content, row.created_at],
  );
  void bumpOnce('first_message', user.id, { lifetime: true });
  const author = publicUser(user);
  await broadcastChannel(channel.id, channel.guild_id, {
    type: 'message:create',
    message: messageShape(row),
    author,
  });
  await deliverChannelMentions({
    channel,
    author: {
      id: author.id,
      username: author.username,
      displayName: author.displayName,
    },
    messageId: id,
    content: item.content,
    at,
  });
}

async function deliverDm(item, user) {
  const dm = await dmForUser(item.target_id, user.id);
  if (!dm) return;
  if (!dm.is_group) {
    if (dm.request_state !== 'accepted') return;
    const peerId = otherMember(dm, user.id);
    if (!peerId || (await isBlockedEither(user.id, peerId))) return;
  }
  const id = crypto.randomUUID();
  const at = Date.now();
  const row = {
    id,
    dm_id: dm.id,
    author_id: user.id,
    content: item.content,
    created_at: at,
    edited_at: null,
    media_id: null,
    media_ids: [],
  };
  await run(
    'INSERT INTO dm_messages (id, dm_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
    [row.id, row.dm_id, row.author_id, row.content, row.created_at],
  );
  void bumpOnce('first_message', user.id, { lifetime: true });
  const author = publicUser(user);
  const message = shapeDmMessage(row, [], author);
  await deliverDmMessage({
    dm,
    sender: user,
    author,
    message,
    pushBody: String(item.content).slice(0, 80),
  });
}

async function deliverDue() {
  for (let count = 0; count < 20; count += 1) {
    const item = await one(
      `DELETE FROM scheduled_messages
        WHERE id = (
          SELECT id FROM scheduled_messages
           WHERE send_at <= $1
           ORDER BY send_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING *`,
      [Date.now()],
    );
    if (!item) return;
    try {
      const user = await one('SELECT * FROM users WHERE id = $1', [item.user_id]);
      if (!user) continue;
      // A suspended account cannot post. Drop a due scheduled message instead
      // of delivering it later or queueing it again.
      if (suspensionActive(user)) continue;
      if (item.scope === 'channel') await deliverChannel(item, user);
      else if (item.scope === 'dm') await deliverDm(item, user);
    } catch (error) {
      console.error('[scheduled] delivery failed:', error?.message ?? error);
    }
  }
}

export function startScheduledMessages() {
  if (timer) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await deliverDue();
    } catch (error) {
      console.error('[scheduled] tick failed:', error?.message ?? error);
    } finally {
      running = false;
    }
  };
  timer = setInterval(() => void tick(), 2000);
  timer.unref?.();
  void tick();
}
