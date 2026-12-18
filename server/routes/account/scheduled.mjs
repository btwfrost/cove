import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { dmForUser, otherMember } from '../../dm.mjs';
import { isBlockedEither } from '../../friends.mjs';
import { BITS, channelAccess } from '../../perms.mjs';
import { needsScreening } from '../../screening.mjs';

/** Scheduled messages. */
export function registerScheduledRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, contactText, channelFor, memberTimeout, UUID, MAX_MESSAGE } = deps;

  const SCHEDULED_SELECT = `SELECT s.*,
         c.name AS channel_name, g.name AS guild_name,
         d.name AS dm_name, d.is_group AS dm_is_group
    FROM scheduled_messages s
    LEFT JOIN channels c ON s.scope = 'channel' AND c.id = s.target_id
    LEFT JOIN guilds g ON g.id = c.guild_id
    LEFT JOIN dms d ON s.scope = 'dm' AND d.id = s.target_id`;

  function scheduledView(row) {
    return {
      id: row.id,
      scope: row.scope,
      targetId: row.target_id,
      content: row.content,
      sendAt: Number(row.send_at),
      createdAt: Number(row.created_at),
      channelName: row.scope === 'channel' ? (row.channel_name ?? null) : null,
      guildName: row.scope === 'channel' ? (row.guild_name ?? null) : null,
      dmName: row.scope === 'dm' && row.dm_is_group ? (row.dm_name ?? null) : null,
    };
  }

  router.get('/scheduled', requireAuth, async (req, res) => {
    const rows = await all(
      `${SCHEDULED_SELECT} WHERE s.user_id = $1 ORDER BY s.send_at ASC LIMIT 100`,
      [req.user.id],
    );
    res.json({ scheduled: rows.map(scheduledView) });
  });

  router.post('/scheduled', requireAuth, async (req, res) => {
    if (!rateLimit(`schedule:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const scope = String(req.body?.scope ?? '');
    const targetId = String(req.body?.targetId ?? '');
    if (!['channel', 'dm'].includes(scope) || !UUID.test(targetId))
      return fail(res, 400, 'Pick a conversation.');
    const content = contactText(req.body?.content);
    if (!content) return fail(res, 400, 'Write a message first.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');
    const sendAt = Number(req.body?.sendAt);
    const at = now();
    if (!Number.isFinite(sendAt) || sendAt < at + 1000 || sendAt > at + 30 * 24 * 60 * 60_000)
      return fail(res, 400, 'Pick a time between 1 second and 30 days from now.');
    if (scope === 'channel') {
      const channel = await channelFor(targetId, req.user.id);
      if (!channel || channel.type !== 'text') return fail(res, 404, 'Channel not found.');
      const seen = await channelAccess(channel.id, channel.guild_id, req.user.id, 'viewChannel');
      const send = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
      if (!seen.ok || !send.ok) return fail(res, 403, 'You cannot send messages there.');
      if ((await memberTimeout(channel.guild_id, req.user.id)) > at)
        return fail(res, 403, 'You are timed out in this server.');
      if (await needsScreening(channel.guild_id, req.user.id))
        return fail(res, 403, 'Accept the server rules before scheduling messages.');
      if (/@(everyone|here)\b/i.test(content) && (send.bits & BITS.mentionEveryone) === 0)
        return fail(res, 403, 'You cannot ping everyone in this server.');
    } else {
      const dm = await dmForUser(targetId, req.user.id);
      if (!dm) return fail(res, 404, 'Conversation not found.');
      if (!dm.is_group && dm.request_state === 'pending')
        return fail(res, 403, 'Wait for them to accept your message request.');
      if (!dm.is_group && (await isBlockedEither(req.user.id, otherMember(dm, req.user.id))))
        return fail(res, 403, 'You cannot message this person.');
    }
    const id = crypto.randomUUID();
    await run(
      `INSERT INTO scheduled_messages (id, user_id, scope, target_id, content, send_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, req.user.id, scope, targetId, content, sendAt, at],
    );
    const row = await one(`${SCHEDULED_SELECT} WHERE s.id = $1`, [id]);
    res.status(201).json({ scheduled: scheduledView(row) });
  });

  router.delete('/scheduled/:id', requireAuth, async (req, res) => {
    const removed = await run('DELETE FROM scheduled_messages WHERE id = $1 AND user_id = $2', [
      req.params.id,
      req.user.id,
    ]);
    if (!removed) return fail(res, 404, 'That scheduled message is gone.');
    res.json({ ok: true });
  });
}
