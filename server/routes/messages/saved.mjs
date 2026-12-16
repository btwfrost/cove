import { all, one, run } from '../../db.mjs';
import { dmForUser } from '../../dm.mjs';
import { mediaUrl } from '../../public.mjs';

/** Saved messages and direct message bookmarks. */
export function registerSaved(router, ctx) {
  const { requireAuth, fail, rateLimit, now, channelVisible, withMedia } = ctx;

  const MAX_SAVED = 200;

  // The limit is one number for the whole account. A channel save and a
  // direct message save both use it, so the two lists cannot grow to 400.
  async function savedCount(userId) {
    const row = await one(
      `SELECT (SELECT count(*) FROM saved_messages WHERE user_id = $1)
            + (SELECT count(*) FROM saved_dm_messages WHERE user_id = $1) AS n`,
      [userId],
    );
    return Number(row?.n ?? 0);
  }

  // A direct message has no channel or server, so it gets its own table and
  // its own bookmark routes. Both lists arrive as one sorted list.
  router.get('/saved', requireAuth, async (req, res) => {
    const [rows, dmRows] = await Promise.all([
      all(
        `SELECT s.saved_at, m.id, m.channel_id, m.author_id, m.content, m.created_at,
                m.media_id, m.media_ids,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.display_name, u.avatar_color, u.avatar_media_id
           FROM saved_messages s
           JOIN messages m ON m.id = s.message_id
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
          WHERE s.user_id = $1
          ORDER BY s.saved_at DESC
          LIMIT $2`,
        [req.user.id, MAX_SAVED],
      ),
      all(
        `SELECT s.saved_at, m.id, m.dm_id, m.author_id, m.content, m.created_at,
                m.media_id, m.media_ids,
                u.display_name, u.avatar_color, u.avatar_media_id,
                COALESCE(
                  NULLIF(d.name, ''),
                  CASE WHEN d.is_group THEN (
                    SELECT string_agg(u2.display_name, ', ' ORDER BY m2.joined_at)
                      FROM dm_members m2 JOIN users u2 ON u2.id = m2.user_id
                     WHERE m2.dm_id = d.id
                  ) ELSE peer.display_name END,
                  'Group'
                ) AS peer_name
           FROM saved_dm_messages s
           JOIN dm_messages m ON m.id = s.dm_message_id
           JOIN dms d ON d.id = m.dm_id
           JOIN users u ON u.id = m.author_id
           LEFT JOIN users peer ON NOT d.is_group
             AND peer.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
          WHERE s.user_id = $1
            AND (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $1)
                 OR d.user_a = $1 OR d.user_b = $1)
          ORDER BY s.saved_at DESC
          LIMIT $2`,
        [req.user.id, MAX_SAVED],
      ),
    ]);
    await withMedia([...rows, ...dmRows]);
    // A channel can become private after a message is saved. The list must not
    // show words the person may no longer read.
    const visible = new Set();
    await Promise.all(
      [...new Set(rows.map((row) => row.channel_id))].map(async (channelId) => {
        if (await channelVisible(channelId, req.user.id)) visible.add(channelId);
      }),
    );
    const channelSaved = rows
      .filter((row) => visible.has(row.channel_id))
      .map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        dmName: null,
        authorId: row.author_id,
        authorName: row.display_name,
        authorColor: row.avatar_color,
        authorAvatarUrl: mediaUrl(row.avatar_media_id),
        content: row.content,
        attachments: row.media_items ?? [],
        createdAt: row.created_at,
        savedAt: row.saved_at,
      }));
    const dmSaved = dmRows.map((row) => ({
      id: row.id,
      channelId: null,
      channelName: null,
      guildId: null,
      guildName: null,
      dmId: row.dm_id,
      dmName: row.peer_name,
      authorId: row.author_id,
      authorName: row.display_name,
      authorColor: row.avatar_color,
      authorAvatarUrl: mediaUrl(row.avatar_media_id),
      content: row.content,
      attachments: row.media_items ?? [],
      createdAt: row.created_at,
      savedAt: row.saved_at,
    }));
    res.json({
      saved: [...channelSaved, ...dmSaved]
        .sort((a, b) => b.savedAt - a.savedAt)
        .slice(0, MAX_SAVED),
    });
  });

  router.put('/messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT id, channel_id FROM messages WHERE id = $1', [
      req.params.messageId,
    ]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');

    const existing = await one(
      'SELECT 1 AS ok FROM saved_messages WHERE user_id = $1 AND message_id = $2',
      [req.user.id, row.id],
    );
    const savedAt = now();
    if (!existing) {
      if ((await savedCount(req.user.id)) >= MAX_SAVED) {
        return fail(res, 400, `You can save ${MAX_SAVED} messages. Remove one first.`);
      }
      await run(
        'INSERT INTO saved_messages (user_id, message_id, saved_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [req.user.id, row.id, savedAt],
      );
    }
    res.json({ ok: true, savedAt, alreadySaved: Boolean(existing) });
  });

  router.delete('/messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    await run('DELETE FROM saved_messages WHERE user_id = $1 AND message_id = $2', [
      req.user.id,
      req.params.messageId,
    ]);
    res.json({ ok: true });
  });

  router.put('/dm-messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT id, dm_id FROM dm_messages WHERE id = $1', [
      req.params.messageId,
    ]);
    if (!row || !(await dmForUser(row.dm_id, req.user.id))) {
      return fail(res, 404, 'Message not found.');
    }
    const existing = await one(
      'SELECT 1 AS ok FROM saved_dm_messages WHERE user_id = $1 AND dm_message_id = $2',
      [req.user.id, row.id],
    );
    const savedAt = now();
    if (!existing) {
      if ((await savedCount(req.user.id)) >= MAX_SAVED) {
        return fail(res, 400, `You can save ${MAX_SAVED} messages. Remove one first.`);
      }
      await run(
        `INSERT INTO saved_dm_messages (user_id, dm_message_id, saved_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [req.user.id, row.id, savedAt],
      );
    }
    res.json({ ok: true, savedAt, alreadySaved: Boolean(existing) });
  });

  router.delete('/dm-messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    await run('DELETE FROM saved_dm_messages WHERE user_id = $1 AND dm_message_id = $2', [
      req.user.id,
      req.params.messageId,
    ]);
    res.json({ ok: true });
  });
}
