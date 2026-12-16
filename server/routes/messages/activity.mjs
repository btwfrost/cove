import { all, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { plainText } from '../../text.mjs';
import { planSearchDays } from '../../billing.mjs';
import { viewableChannelIds } from '../../perms.mjs';
import { mediaUrl } from '../../public.mjs';

/** Read markers, typing and message search. */
export function registerActivity(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    channelVisible,
    memberIsTimedOut,
  } = ctx;

  router.post('/channels/:channelId/read', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const at = Number(req.body?.at) || now();
    await run(
      `INSERT INTO reads (user_id, channel_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, channel_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
      [req.user.id, channel.id, at],
    );
    res.json({ ok: true });
  });

  router.post('/channels/:channelId/typing', requireAuth, async (req, res) => {
    if (!rateLimit(`typing:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    await broadcastChannel(
      channel.id,
      channel.guild_id,
      {
        type: 'typing',
        channelId: channel.id,
        userId: req.user.id,
        displayName: req.user.displayName,
      },
      req.user.id,
    );
    res.json({ ok: true });
  });

  router.get('/search/messages', requireAuth, async (req, res) => {
    if (!rateLimit(`messagesearch:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const q = plainText(req.query.q, 80);
    if (q.length < 2) return fail(res, 400, 'Type at least two letters.');

    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    // Free reads one year, Plus three years, Pro every message. Zero means no
    // lower bound, so the same query serves all three.
    const planDays = planSearchDays(req.user.plan);
    const since = planDays > 0 ? Date.now() - planDays * 24 * 60 * 60 * 1000 : 0;

    // A search inside one channel only reads that channel, and only when the
    // caller may read it at all.
    let onlyChannel = null;
    const askedChannel = String(req.query.channelId ?? '').trim();
    if (askedChannel) {
      onlyChannel = await channelVisible(askedChannel, req.user.id);
      if (!onlyChannel) return fail(res, 404, 'Channel not found.');
    }

    if (onlyChannel) {
      const rows = await all(
        `SELECT m.id, m.content, m.created_at, m.channel_id,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
          WHERE m.channel_id = $1
            AND m.content ILIKE $2 ESCAPE '\\'
            AND m.created_at > $3
          ORDER BY m.created_at DESC
          LIMIT 30`,
        [onlyChannel.id, pattern, since],
      );
      const found = rows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      }));
      res.json({ results: found, channelId: onlyChannel.id });
      return;
    }

    // Build the set of channels this person may see BEFORE the limit, so a
    // hidden channel cannot push visible matches out of the 30 results.
    const memberships = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [
      req.user.id,
    ]);
    const visibleIds = [];
    for (const entry of memberships) {
      const channelRows = await all(
        "SELECT id FROM channels WHERE guild_id = $1 AND type = 'text'",
        [entry.guild_id],
      );
      const seen = await viewableChannelIds(
        channelRows.map((row) => row.id),
        entry.guild_id,
        req.user.id,
      );
      for (const id of seen) visibleIds.push(id);
    }
    const guildRows = visibleIds.length
      ? await all(
          `SELECT m.id, m.content, m.created_at, m.channel_id,
                  c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                  u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
             FROM messages m
             JOIN channels c ON c.id = m.channel_id
             JOIN guilds g ON g.id = c.guild_id
             JOIN users u ON u.id = m.author_id
            WHERE m.channel_id = ANY($3::text[])
              AND m.content ILIKE $1 ESCAPE '\\'
              AND m.created_at > $2
            ORDER BY m.created_at DESC
            LIMIT 60`,
          [pattern, since, visibleIds],
        )
      : [];

    const dmRows = await all(
      `SELECT m.id, m.content, m.created_at, m.dm_id,
              p.username AS peer_username,
              COALESCE(
                NULLIF(d.name, ''),
                CASE WHEN d.is_group THEN (
                  SELECT string_agg(u2.display_name, ', ' ORDER BY m2.joined_at)
                    FROM dm_members m2 JOIN users u2 ON u2.id = m2.user_id
                   WHERE m2.dm_id = d.id
                ) ELSE p.display_name END,
                'Group'
              ) AS peer_name,
              u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
         FROM dm_messages m
         JOIN dms d ON d.id = m.dm_id
         LEFT JOIN users p ON NOT d.is_group
           AND p.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
         JOIN users u ON u.id = m.author_id
        WHERE (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $1)
               OR d.user_a = $1 OR d.user_b = $1)
          AND m.content ILIKE $2 ESCAPE '\\'
          AND m.created_at > $3
        ORDER BY m.created_at DESC
        LIMIT 30`,
      [req.user.id, pattern, since],
    );

    const results = [
      ...guildRows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
      ...dmRows.map((row) => ({
        id: row.id,
        channelId: null,
        channelName: row.peer_name,
        guildId: null,
        guildName: null,
        dmId: row.dm_id,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
    ]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30);

    res.json({ results });
  });
}
