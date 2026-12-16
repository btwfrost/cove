import { all, one, run } from '../../db.mjs';
import { readToken, userByToken } from '../../auth.mjs';
import { broadcastGuild, getPresence, sendToPeers, sendToUser } from '../../hub.mjs';
import { forgetDirectory } from '../../directory.mjs';
import { bump } from '../../metrics.mjs';
import { DIRECTORY_TAGS, cleanTags } from '../../directoryTags.mjs';
import { ROLE_OWNER, guildAccess } from '../../perms.mjs';

export function addGuildDirectoryRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    clean,
    membership,
    afterMembershipChange,
    auditLog,
    guildPayload,
  } = deps;

  // The public list. No account is needed to read it. When the caller is
  // signed in, each row says whether they are already in that server.
  router.get('/directory', async (req, res) => {
    const token = readToken(req);
    const user = token ? await userByToken(token) : null;
    const wantedTag = DIRECTORY_TAGS.includes(String(req.query?.tag ?? ''))
      ? String(req.query.tag)
      : null;
    const rows = await all(
      `SELECT g.id, g.name, g.icon_color, g.icon_media_id, g.directory_blurb,
              g.directory_tags, g.directory_official, g.directory_featured,
              (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
         FROM guilds g
        WHERE g.listed = TRUE AND g.directory_blocked = FALSE
          AND ($1::text IS NULL OR $1 = ANY(g.directory_tags))
        ORDER BY g.directory_official DESC, g.directory_featured DESC,
                 member_count DESC, g.name ASC
        LIMIT 60`,
      [wantedTag],
    );
    let mine = new Set();
    if (user) {
      const list = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [user.id]);
      mine = new Set(list.map((row) => row.guild_id));
    }
    res.json({
      servers: rows.map((row) => ({
        id: row.id,
        name: row.name,
        iconColor: row.icon_color,
        iconUrl: row.icon_media_id ? `/api/media/${row.icon_media_id}` : null,
        blurb: row.directory_blurb ?? '',
        memberCount: row.member_count ?? 0,
        joined: mine.has(row.id),
        tags: row.directory_tags ?? [],
        official: Boolean(row.directory_official),
      })),
    });
  });

  // Join a server that its owner put in the public list. A private server is
  // never joined this way, so its id alone gives nobody access.
  router.post('/directory/:guildId/join', requireAuth, async (req, res) => {
    if (!rateLimit(`join:${req.user.id}`, 10, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const guild = await one(
      'SELECT id, name, listed, directory_blocked FROM guilds WHERE id = $1',
      [req.params.guildId],
    );
    if (!guild || !guild.listed || guild.directory_blocked) {
      return fail(res, 404, 'That server is not in the public list.');
    }
    const banned = await one(
      'SELECT 1 AS banned FROM guild_bans WHERE guild_id = $1 AND user_id = $2',
      [guild.id, req.user.id],
    );
    if (banned) return fail(res, 403, 'You are banned from this server.');

    if (!(await membership(guild.id, req.user.id))) {
      // Only a new arrival uses the server's join budget, and the insert is
      // atomic so two clicks cannot announce the same join twice.
      const joinIp = req.clientIp ?? 'unknown';
      if (
        !rateLimit(`join-guild:${guild.id}`, 60, 60_000) ||
        !rateLimit(`join-guild-ip:${guild.id}:${joinIp}`, 25, 10 * 60_000)
      ) {
        return fail(res, 429, 'This server is taking a short break from new people.');
      }
      const added = await one(
        `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
         VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING
         RETURNING user_id`,
        [guild.id, req.user.id, now()],
      );
      if (added) {
        void bump('join');
        await deps.announceJoin?.(guild.id, req.user.id);
        await afterMembershipChange(guild.id);
        await broadcastGuild(guild.id, { type: 'guild:members', guildId: guild.id });
        const joined = await guildPayload(guild.id, req.user.id);
        sendToUser(req.user.id, { type: 'guild:join', guild: joined });
        await sendToPeers(req.user.id, {
          type: 'presence',
          userId: req.user.id,
          status: getPresence(req.user.id),
          at: Date.now(),
        });
      }
    }

    const payload = await guildPayload(guild.id, req.user.id);
    if (!payload) return fail(res, 404, 'That server is not in the public list.');
    res.json({ guild: payload });
  });

  // Only the owner decides that a server can be found. A listed server shows
  // its name, icon and short text, never its channels or messages.
  router.patch('/guilds/:guildId/directory', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    if (access.role !== ROLE_OWNER) {
      return fail(res, 403, 'Only the owner can list this server.');
    }
    const listed = Boolean(req.body?.listed);
    const blurb = clean(req.body?.blurb, 160) || null;
    const tags = cleanTags(req.body?.tags);
    const current = await one('SELECT directory_blocked FROM guilds WHERE id = $1', [guildId]);
    if (!current) return fail(res, 404, 'That server is gone.');
    if (listed && current.directory_blocked) {
      return fail(
        res,
        403,
        'The operator removed this server from the public list. Ask the operator to restore it first.',
      );
    }
    await run(
      'UPDATE guilds SET listed = $1, directory_blurb = $2, directory_tags = $3 WHERE id = $4',
      [listed, blurb, tags, guildId],
    );
    await auditLog(
      guildId,
      req.user.id,
      'directory_update',
      guildId,
      null,
      listed ? 'Listed in the public directory' : 'Removed from the public directory',
    );
    forgetDirectory();
    const guild = await guildPayload(guildId, req.user.id);
    await broadcastGuild(guildId, { type: 'guild:update', guildId });
    res.json({ guild });
  });
}
