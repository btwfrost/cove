import { all, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { plainText } from '../../text.mjs';
import { planSearchDays } from '../../billing.mjs';
import { viewableChannelIds } from '../../perms.mjs';
import { mediaUrl } from '../../public.mjs';
import { parseSearchQuery } from '../../searchFilters.mjs';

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
    const nickname = await all(
      'SELECT nickname FROM guild_members WHERE guild_id = $1 AND user_id = $2',
      [channel.guild_id, req.user.id],
    );
    await broadcastChannel(
      channel.id,
      channel.guild_id,
      {
        type: 'typing',
        channelId: channel.id,
        userId: req.user.id,
        displayName: nickname[0]?.nickname || req.user.displayName,
      },
      req.user.id,
    );
    res.json({ ok: true });
  });

  router.get('/search/messages', requireAuth, async (req, res) => {
    if (!rateLimit(`messagesearch:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const parsed = parseSearchQuery(plainText(req.query.q, 200));
    if (parsed.error) return fail(res, 400, parsed.error);
    if (parsed.from?.toLowerCase() === 'me') parsed.from = req.user.username;
    const q = parsed.text;
    const hasFilters = Boolean(
      parsed.from ||
        parsed.has ||
        parsed.before !== null ||
        parsed.after !== null ||
        parsed.in,
    );
    if (!q && !hasFilters) return fail(res, 400, 'Type at least two letters.');
    if (q && q.length < 2 && !hasFilters) return fail(res, 400, 'Type at least two letters.');

    const pattern = q ? `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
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
    if (
      onlyChannel &&
      parsed.in &&
      onlyChannel.id !== parsed.in &&
      onlyChannel.name.toLowerCase() !== parsed.in.toLowerCase()
    ) {
      return res.json({ results: [], channelId: onlyChannel.id });
    }

    if (onlyChannel) {
      const params = [onlyChannel.id];
      const clauses = searchClauses('m', parsed, pattern, since, params);
      const rows = await all(
        `SELECT m.id, m.content, m.created_at, m.channel_id,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
                COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS shown_name
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
           LEFT JOIN guild_members gm ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
          WHERE m.channel_id = $1
            ${clauses.length ? `AND ${clauses.join(' AND ')}` : ''}
          ORDER BY m.created_at DESC
          LIMIT 30`,
        params,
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
          displayName: row.shown_name ?? row.display_name,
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
    let channelIds = visibleIds;
    if (parsed.in) {
      const matching = channelIds.length
        ? await all(
            'SELECT id FROM channels WHERE id = ANY($1::text[]) AND (LOWER(name) = LOWER($2) OR id = $2)',
            [channelIds, parsed.in],
          )
        : [];
      channelIds = matching.map((row) => row.id);
    }
    let guildRows = [];
    if (channelIds.length) {
      const params = [channelIds];
      const clauses = searchClauses('m', parsed, pattern, since, params);
      guildRows = await all(
        `SELECT m.id, m.content, m.created_at, m.channel_id,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
                COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS shown_name
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
           LEFT JOIN guild_members gm ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
          WHERE m.channel_id = ANY($1::text[])
            ${clauses.length ? `AND ${clauses.join(' AND ')}` : ''}
          ORDER BY m.created_at DESC
          LIMIT 60`,
        params,
      );
    }

    let dmRows = [];
    if (!parsed.in) {
      const params = [req.user.id];
      const clauses = searchClauses('m', parsed, pattern, since, params);
      dmRows = await all(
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
            AND (d.is_group OR d.request_state = 'accepted')
            ${clauses.length ? `AND ${clauses.join(' AND ')}` : ''}
          ORDER BY m.created_at DESC
          LIMIT 30`,
        params,
      );
    }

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
          displayName: row.shown_name ?? row.display_name,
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

function searchClauses(alias, filters, pattern, since, params) {
  const clauses = [];
  const add = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (pattern) clauses.push(`${alias}.content ILIKE ${add(pattern)} ESCAPE '\\'`);
  if (since > 0) clauses.push(`${alias}.created_at > ${add(since)}`);
  if (filters.from) {
    const p = add(filters.from);
    clauses.push(`(LOWER(u.username) = LOWER(${p}) OR LOWER(u.display_name) = LOWER(${p}))`);
  }
  if (filters.before !== null) clauses.push(`${alias}.created_at < ${add(filters.before)}`);
  if (filters.after !== null) clauses.push(`${alias}.created_at >= ${add(filters.after)}`);
  if (filters.has) clauses.push(mediaCondition(alias, filters.has));
  return clauses;
}

function mediaCondition(alias, has) {
  if (has === 'link') return `${alias}.content ~* 'https?://'`;
  const match = `(md.id = ${alias}.media_id OR md.id = ANY(COALESCE(${alias}.media_ids, ARRAY[]::text[])))`;
  if (has === 'image') {
    return `EXISTS (SELECT 1 FROM media md WHERE ${match} AND md.mime LIKE 'image/%')`;
  }
  if (has === 'video') {
    return `EXISTS (SELECT 1 FROM media md WHERE ${match} AND md.mime LIKE 'video/%')`;
  }
  return `EXISTS (SELECT 1 FROM media md WHERE ${match} AND md.kind = 'file')`;
}
