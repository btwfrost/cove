import { all, one, run } from '../db.mjs';
import { channelAccess } from '../perms.mjs';
import { mediaUrl } from '../public.mjs';
import { NOTIFY_LEVELS, invalidateNotifyPrefs } from '../notifyPrefs.mjs';

/**
 * Per-server and per-channel notice levels, plus the mention inbox.
 *
 * The inbox is its own table. A mention row is written when a message names a
 * person, so opening the list never reads message text. A row is filtered
 * again on every read: a person who lost access to a channel loses its old
 * mentions too.
 */
export function addNotificationRoutes(router, deps) {
  const { requireAuth, fail, rateLimit } = deps;
  const levels = new Set(NOTIFY_LEVELS);

  router.get('/notification-prefs', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT guild_id, channel_id, level, expires_at FROM notification_prefs
        WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)`,
      [req.user.id, Date.now()],
    );
    res.json({
      levels: rows.map((row) => ({
        guildId: row.guild_id,
        channelId: row.channel_id || null,
        level: row.level,
        expiresAt: row.expires_at == null ? null : Number(row.expires_at),
      })),
    });
  });

  router.put('/notification-prefs', requireAuth, async (req, res) => {
    if (!rateLimit(`notify-prefs:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const guildId = String(req.body?.guildId ?? '').trim();
    const channelId = String(req.body?.channelId ?? '').trim();
    const level = String(req.body?.level ?? '').trim();
    if (!levels.has(level)) return fail(res, 400, 'Pick all, mentions or none.');
    if (!guildId) return fail(res, 400, 'Which server?');
    let expiresAt = null;
    if (req.body?.durationMinutes != null && req.body.durationMinutes !== '') {
      const minutes = Number(req.body.durationMinutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) {
        return fail(res, 400, 'Pick a mute time from 1 minute up to 30 days.');
      }
      expiresAt = Date.now() + minutes * 60_000;
    }

    const member = await one(
      'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
      [guildId, req.user.id],
    );
    if (!member) return fail(res, 404, 'That server is not yours.');

    if (channelId) {
      const channel = await one('SELECT id FROM channels WHERE id = $1 AND guild_id = $2', [
        channelId,
        guildId,
      ]);
      if (!channel) return fail(res, 404, 'That channel is not in this server.');
      const seen = await channelAccess(channelId, guildId, req.user.id, 'viewChannel');
      if (!seen.ok) return fail(res, 403, 'You cannot see that channel.');
    }

    await run(
      `INSERT INTO notification_prefs (user_id, guild_id, channel_id, level, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, guild_id, channel_id)
       DO UPDATE SET level = EXCLUDED.level, expires_at = EXCLUDED.expires_at`,
      [req.user.id, guildId, channelId, level, expiresAt],
    );
    invalidateNotifyPrefs(req.user.id, guildId);
    res.json({ ok: true, guildId, channelId: channelId || null, level, expiresAt });
  });

  // Drop one channel override (or a server choice) so it follows the default.
  router.delete('/notification-prefs', requireAuth, async (req, res) => {
    if (!rateLimit(`notify-prefs:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const guildId = String(req.query?.guildId ?? '').trim();
    const channelId = String(req.query?.channelId ?? '').trim();
    if (!guildId) return fail(res, 400, 'Which server?');
    await run(
      'DELETE FROM notification_prefs WHERE user_id = $1 AND guild_id = $2 AND channel_id = $3',
      [req.user.id, guildId, channelId],
    );
    invalidateNotifyPrefs(req.user.id, guildId);
    res.json({ ok: true, guildId, channelId: channelId || null, cleared: true });
  });

  router.get('/mentions', requireAuth, async (req, res) => {
    if (!rateLimit(`mentions:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const rows = await all(
      `SELECT m.id, m.channel_id, m.guild_id, m.message_id, m.created_at, m.read_at,
              msg.content, u.id AS author_id, u.username, u.display_name,
              u.avatar_color, u.avatar_media_id,
              c.name AS channel_name, g.name AS guild_name
         FROM mentions m
         JOIN messages msg ON msg.id = m.message_id
         JOIN users u ON u.id = msg.author_id
         JOIN channels c ON c.id = m.channel_id
         JOIN guilds g ON g.id = m.guild_id
        WHERE m.user_id = $1
        ORDER BY m.created_at DESC
        LIMIT 40`,
      [req.user.id],
    );

    // The table can hold a mention from before a channel became private.
    // Ask the permission rule once per channel, not once per row.
    const seen = new Map();
    const visible = [];
    for (const row of rows) {
      let allowed = seen.get(row.channel_id);
      if (allowed === undefined) {
        const member = await one(
          'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
          [row.guild_id, req.user.id],
        );
        allowed = Boolean(member) && (await channelAccess(
          row.channel_id,
          row.guild_id,
          req.user.id,
          'viewChannel',
        )).ok;
        seen.set(row.channel_id, allowed);
      }
      if (allowed) visible.push(row);
    }

    const unread = visible.filter((row) => !row.read_at).length;
    res.json({
      unread,
      mentions: visible.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        channelId: row.channel_id,
        guildId: row.guild_id,
        guildName: row.guild_name,
        channelName: row.channel_name,
        content: String(row.content ?? '').slice(0, 240),
        createdAt: row.created_at,
        readAt: row.read_at ?? null,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
    });
  });

  router.get('/replies', requireAuth, async (req, res) => {
    if (!rateLimit(`replies:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const rows = await all(
      `SELECT r.id, r.channel_id, r.guild_id, r.message_id, r.parent_id, r.created_at, r.read_at,
              msg.content, parent.content AS parent_content,
              u.id AS author_id, u.username, u.display_name,
              u.avatar_color, u.avatar_media_id,
              c.name AS channel_name, g.name AS guild_name
         FROM reply_alerts r
         JOIN messages msg ON msg.id = r.message_id
         JOIN messages parent ON parent.id = r.parent_id
         JOIN users u ON u.id = msg.author_id
         JOIN channels c ON c.id = r.channel_id
         JOIN guilds g ON g.id = r.guild_id
        WHERE r.user_id = $1
        ORDER BY r.created_at DESC
        LIMIT 40`,
      [req.user.id],
    );

    // A reply in a channel that later became private is not shown. Ask the
    // permission rule once per channel, not once per row.
    const seen = new Map();
    const visible = [];
    for (const row of rows) {
      let allowed = seen.get(row.channel_id);
      if (allowed === undefined) {
        const member = await one(
          'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
          [row.guild_id, req.user.id],
        );
        allowed =
          Boolean(member) &&
          (await channelAccess(row.channel_id, row.guild_id, req.user.id, 'viewChannel')).ok;
        seen.set(row.channel_id, allowed);
      }
      if (allowed) visible.push(row);
    }

    const unread = visible.filter((row) => !row.read_at).length;
    res.json({
      unread,
      replies: visible.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        parentId: row.parent_id,
        channelId: row.channel_id,
        guildId: row.guild_id,
        guildName: row.guild_name,
        channelName: row.channel_name,
        content: String(row.content ?? '').slice(0, 240),
        parentContent: String(row.parent_content ?? '').slice(0, 120),
        createdAt: row.created_at,
        readAt: row.read_at ?? null,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
    });
  });

  router.post('/replies/read', requireAuth, async (req, res) => {
    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.map(String))].filter((id) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
        )
      : [];
    if (ids.length) {
      await run(
        'UPDATE reply_alerts SET read_at = $1 WHERE user_id = $2 AND id = ANY($3::text[]) AND read_at IS NULL',
        [Date.now(), req.user.id, ids],
      );
    } else {
      await run('UPDATE reply_alerts SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL', [
        Date.now(),
        req.user.id,
      ]);
    }
    res.json({ ok: true });
  });

  router.post('/mentions/read', requireAuth, async (req, res) => {
    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.map(String))].filter((id) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
        )
      : [];
    if (ids.length) {
      await run(
        'UPDATE mentions SET read_at = $1 WHERE user_id = $2 AND id = ANY($3::text[]) AND read_at IS NULL',
        [Date.now(), req.user.id, ids],
      );
    } else {
      await run('UPDATE mentions SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL', [
        Date.now(),
        req.user.id,
      ]);
    }
    res.json({ ok: true });
  });
}
