import crypto from 'node:crypto';
import { one, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { channelAccess, BITS } from '../../perms.mjs';
import { enforceAutoMod } from '../../automod.mjs';
import { needsScreening } from '../../screening.mjs';
import { messageText } from '../../text.mjs';
import { publicUserFromSession } from '../../public.mjs';
import { take, waitSeconds } from '../../rate.mjs';

/** Forward a visible channel message into another text channel. */
export function registerForwarding(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    channelVisible,
    memberIsTimedOut,
    newMemberPause,
    withMedia,
    shapeMessage,
    MAX_MESSAGE,
    UUID,
  } = ctx;

  router.post('/messages/:messageId/forward', requireAuth, async (req, res) => {
    if (!rateLimit(`forward:${req.user.id}`, 20, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    if (!UUID.test(String(req.params.messageId ?? ''))) {
      return fail(res, 404, 'Message not found.');
    }
    const targetId = String(req.body?.channelId ?? '').trim();
    if (!UUID.test(targetId)) return fail(res, 400, 'Pick a text channel.');

    const original = await one(
      `SELECT m.*, c.name AS channel_name, c.guild_id AS channel_guild_id,
              g.name AS guild_name, u.username,
              COALESCE(NULLIF(gm.nickname, ''), u.display_name, u.username) AS author_name
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         LEFT JOIN guilds g ON g.id = c.guild_id
         JOIN users u ON u.id = m.author_id
         LEFT JOIN guild_members gm
           ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
        WHERE m.id = $1`,
      [req.params.messageId],
    );
    if (!original) return fail(res, 404, 'Message not found.');
    const source = await channelVisible(original.channel_id, req.user.id);
    if (!source) return fail(res, 404, 'Message not found.');

    const target = await channelVisible(targetId, req.user.id);
    if (!target) return fail(res, 404, 'Channel not found.');
    if (target.type !== 'text') return fail(res, 400, 'Forward to a text channel.');
    if (await memberIsTimedOut(target, req.user.id)) {
      return fail(res, 403, 'You are timed out in that server.');
    }
    if (target.guild_id && (await needsScreening(target.guild_id, req.user.id))) {
      return fail(res, 403, 'Accept the server rules before forwarding messages.');
    }
    const access = await channelAccess(target.id, target.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);

    const content = messageText(original.content ?? '');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');
    const embeds = Array.isArray(original.embeds) ? original.embeds : [];
    if (!content && embeds.length === 0 && !original.media_id) {
      return fail(res, 400, 'This message cannot be forwarded.');
    }
    if (/@(everyone|here)\b/i.test(content) && (access.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }
    if (await newMemberPause(target, req.user)) {
      return fail(res, 429, 'New members wait five seconds between messages.');
    }
    const verdict = await enforceAutoMod({
      channel: target,
      user: { ...req.user, is_bot: req.user.isBot === true || req.user.is_bot === true },
      content,
    });
    if (verdict) return fail(res, verdict.status, verdict.error);
    const slowmode = Number(target.slowmode_seconds ?? 0);
    if (slowmode > 0) {
      const key = `slow:${req.user.id}:${target.id}`;
      if (!take(key, 1, slowmode * 1000)) {
        return fail(res, 429, `Slow mode: wait ${waitSeconds(key)} s.`);
      }
    }

    const forwardedFrom = {
      messageId: original.id,
      channelId: original.channel_id,
      channelName: original.channel_name,
      guildId: original.channel_guild_id ?? null,
      guildName: original.guild_name ?? null,
      authorId: original.author_id,
      authorName: original.author_name ?? original.username,
      createdAt: Number(original.created_at),
    };
    const id = crypto.randomUUID();
    const time = now();
    await run(
      `INSERT INTO messages
         (id, channel_id, author_id, content, created_at, embeds, media_id, media_ids, forwarded_from)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb)`,
      [
        id,
        target.id,
        req.user.id,
        content,
        time,
        JSON.stringify(embeds),
        original.media_id ?? null,
        Array.isArray(original.media_ids) ? original.media_ids : [],
        JSON.stringify(forwardedFrom),
      ],
    );
    const fresh = {
      id,
      channel_id: target.id,
      author_id: req.user.id,
      content,
      created_at: time,
      edited_at: null,
      embeds,
      media_id: original.media_id ?? null,
      media_ids: Array.isArray(original.media_ids) ? original.media_ids : [],
      forwarded_from: forwardedFrom,
    };
    await withMedia([fresh]);
    const message = shapeMessage(fresh, [], { replyTo: null, replyCount: 0 });
    await broadcastChannel(target.id, target.guild_id, {
      type: 'message:create',
      message,
      author: publicUserFromSession(req.user),
    });
    res.status(201).json({ message });
  });
}
