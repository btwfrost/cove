import { all, one, run } from '../../db.mjs';
import { broadcastChannel, broadcastGuild } from '../../hub.mjs';
import { needsScreening } from '../../screening.mjs';
import { channelAccess, guildAccess, forgetPermissions } from '../../perms.mjs';
import { evictDeniedVoice } from '../../realtime/voicePermissions.mjs';

/** Reactions and reaction roles on channel messages. */
export function registerReactions(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    channelVisible,
    memberIsTimedOut,
    withMedia,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
  } = ctx;

  router.post('/messages/:messageId/reactions', requireAuth, async (req, res) => {
    if (!rateLimit(`react:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    if (channel.guild_id && (await needsScreening(channel.guild_id, req.user.id))) {
      return fail(res, 403, 'Accept the server rules before reacting.');
    }

    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'addReactions');
    if (!access.ok) return fail(res, access.status, access.error);

    const emoji = String(req.body?.emoji ?? '').slice(0, 8);
    if (!emoji) return fail(res, 400, 'Pick an emoji.');

    const existing = await one(
      'SELECT 1 AS mine FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3',
      [row.id, req.user.id, emoji],
    );
    if (existing) {
      await run('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3', [
        row.id,
        req.user.id,
        emoji,
      ]);
    } else {
      await run(
        'INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4)',
        [row.id, req.user.id, emoji, now()],
      );
    }

    // A configured emoji grants its made role, and removing it takes the role
    // back. The role check joins the server, so a stale row cannot grant a role
    // from another server.
    const config = await one(
      `SELECT r.id, r.name
         FROM reaction_roles rr
         JOIN guild_roles r ON r.id = rr.role_id AND r.guild_id = rr.guild_id
        WHERE rr.message_id = $1 AND rr.emoji = $2 AND rr.guild_id = $3`,
      [row.id, emoji, channel.guild_id],
    );
    if (config) {
      if (existing) {
        await run(
          'DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3',
          [channel.guild_id, req.user.id, config.id],
        );
      } else {
        await run(
          'INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [channel.guild_id, req.user.id, config.id],
        );
      }
      forgetPermissions();
      await evictDeniedVoice(channel.guild_id, { userId: req.user.id });
      await broadcastGuild(channel.guild_id, {
        type: 'guild:members',
        guildId: channel.guild_id,
        roleChange: true,
        userId: req.user.id,
      });
    }

    await withMedia([row]);
    const reactions = await reactionsFor([row.id]);
    const info = await replyInfoFor([row]);
    const message = shapeMessage(row, reactions.get(row.id), info(row));
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message });
    res.json({ message, role: config, granted: Boolean(config && !existing) });
  });

  /* -------------------------------------------------------- reaction roles */

  const reactionRoleShape = (entry) => ({
    messageId: entry.message_id,
    emoji: entry.emoji,
    roleId: entry.role_id,
    roleName: entry.name,
    roleColor: entry.color,
  });

  // Members can read which emoji gives which role. It is a signpost, not a
  // secret: anyone can see the role on the member list anyway.
  router.get('/channels/:channelId/reaction-roles', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const rows = await all(
      `SELECT rr.message_id, rr.emoji, rr.role_id, r.name, r.color
         FROM reaction_roles rr
         JOIN guild_roles r ON r.id = rr.role_id
         JOIN messages m ON m.id = rr.message_id
        WHERE rr.guild_id = $1 AND m.channel_id = $2
        ORDER BY m.created_at ASC`,
      [channel.guild_id, channel.id],
    );
    res.json({ roles: rows.map(reactionRoleShape) });
  });

  router.get('/messages/:messageId/reaction-roles', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const rows = await all(
      `SELECT rr.message_id, rr.emoji, rr.role_id, r.name, r.color
         FROM reaction_roles rr
         JOIN guild_roles r ON r.id = rr.role_id
        WHERE rr.message_id = $1 AND rr.guild_id = $2`,
      [row.id, channel.guild_id],
    );
    res.json({ roles: rows.map(reactionRoleShape) });
  });

  router.put('/messages/:messageId/reaction-roles', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const emoji = String(req.body?.emoji ?? '').trim().slice(0, 8);
    if (!emoji) return fail(res, 400, 'Pick an emoji.');
    const role = await one(
      'SELECT id, name, color, permissions, position FROM guild_roles WHERE id = $1 AND guild_id = $2',
      [String(req.body?.roleId ?? ''), channel.guild_id],
    );
    if (!role) return fail(res, 404, 'That role is not in this server.');

    await run(
      `INSERT INTO reaction_roles (message_id, guild_id, emoji, role_id, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (message_id, emoji)
       DO UPDATE SET role_id = EXCLUDED.role_id, guild_id = EXCLUDED.guild_id`,
      [row.id, channel.guild_id, emoji, role.id, now()],
    );
    // Put the emoji under the message, so people can see and press it.
    await run(
      'INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [row.id, req.user.id, emoji, now()],
    );

    await withMedia([row]);
    const reactions = await reactionsFor([row.id]);
    const info = await replyInfoFor([row]);
    const message = shapeMessage(row, reactions.get(row.id), info(row));
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message });
    res.json({ ok: true, role });
  });

  router.delete('/messages/:messageId/reaction-roles/:emoji', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);
    await run('DELETE FROM reaction_roles WHERE message_id = $1 AND emoji = $2', [
      row.id,
      String(req.params.emoji ?? '').slice(0, 8),
    ]);
    res.json({ ok: true });
  });
}
