import { one, run, tx } from '../../db.mjs';
import { broadcastGuild, getPresence, sendToPeers, sendToUser } from '../../hub.mjs';
import { invalidateGuildCache } from '../../rooms.mjs';
import { bump } from '../../metrics.mjs';
import { guildAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

export function addGuildInviteRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    membership,
    guildPayload,
    newInvite,
  } = deps;

  router.post('/guilds/:guildId/invite', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'createInvite');
    if (!access.ok) return fail(res, access.status, access.error);
    if (req.body?.rotate) {
      // Rotating kills every old invite, so it needs the same right as managing
      // the server. A plain member could otherwise lock everyone out.
      const manage = await guildAccess(guildId, req.user.id, 'manageGuild');
      if (!manage.ok) return fail(res, manage.status, manage.error);
      const needsTwoFactor = await adminNeedsTwoFactor(guildId, manage, req.user);
      if (needsTwoFactor) return fail(res, 403, needsTwoFactor);
      await run('DELETE FROM invites WHERE guild_id = $1', [guildId]);
      const rotated = await newInvite(guildId, req.user.id);
      await broadcastGuild(guildId, { type: 'guild:members', guildId });
      return res.json({ code: rotated });
    }
    const existing = await one(
      'SELECT code FROM invites WHERE guild_id = $1 ORDER BY created_at LIMIT 1',
      [guildId],
    );
    const code = existing ? existing.code : await newInvite(guildId, req.user.id);
    res.json({ code });
  });

  // Make a code with a use limit or an end time. A plain code stays unlimited.
  router.post('/guilds/:guildId/invites', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    if (!rateLimit(`invite-create:${req.user.id}`, 30, 60 * 60_000)) {
      return fail(res, 429, 'Too many invites. Try again later.');
    }
    const access = await guildAccess(guildId, req.user.id, 'createInvite');
    if (!access.ok) return fail(res, access.status, access.error);
    const maxUsesRaw = Number(req.body?.maxUses ?? 0);
    const expiresRaw = Number(req.body?.expiresInHours ?? 0);
    if (!Number.isInteger(maxUsesRaw) || maxUsesRaw < 0 || maxUsesRaw > 1000) {
      return fail(res, 400, 'Use a limit from 0 to 1000.');
    }
    if (!Number.isFinite(expiresRaw) || expiresRaw < 0 || expiresRaw > 720) {
      return fail(res, 400, 'Use an end time from 0 to 720 hours.');
    }
    const maxUses = maxUsesRaw > 0 ? maxUsesRaw : null;
    const expiresAt = expiresRaw > 0 ? now() + Math.round(expiresRaw * 3_600_000) : null;
    const code = await newInvite(guildId, req.user.id, { maxUses, expiresAt });
    res.status(201).json({
      invite: { code, uses: 0, maxUses, expiresAt, createdAt: now() },
    });
  });

  // Preview for the join dialog: the name and size, never the member list.
  router.get('/invites/:code', requireAuth, async (req, res) => {
    if (!rateLimit(`invite-lookup:${req.clientIp ?? 'unknown'}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const invite = await one('SELECT * FROM invites WHERE code = $1', [
      req.params.code.toLowerCase(),
    ]);
    if (!invite) return fail(res, 404, 'That invite is not valid.');
    if (invite.expires_at && Number(invite.expires_at) <= now()) {
      return fail(res, 404, 'That invite has expired.');
    }
    if (invite.max_uses) {
      const used = await one('SELECT COUNT(*)::int AS n FROM invite_uses WHERE code = $1', [
        invite.code,
      ]);
      if ((used?.n ?? 0) >= invite.max_uses) {
        return fail(res, 404, 'That invite has reached its use limit.');
      }
    }

    const banned = await one('SELECT 1 AS banned FROM guild_bans WHERE guild_id = $1 AND user_id = $2', [
      invite.guild_id,
      req.user.id,
    ]);

    const guild = await one('SELECT * FROM guilds WHERE id = $1', [invite.guild_id]);
    if (!guild) return fail(res, 404, 'That invite is not valid.');

    const count = await one('SELECT COUNT(*)::int AS n FROM guild_members WHERE guild_id = $1', [
      guild.id,
    ]);
    res.json({
      guild: {
        id: guild.id,
        name: guild.name,
        iconColor: guild.icon_color,
        iconUrl: guild.icon_media_id ? `/api/media/${guild.icon_media_id}` : null,
        memberCount: count?.n ?? 0,
      },
      alreadyMember: Boolean(await membership(guild.id, req.user.id)),
      banned: Boolean(banned),
    });
  });

  router.post('/invites/:code', requireAuth, async (req, res) => {
    if (!rateLimit(`join:${req.user.id}`, 10, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const invite = await one('SELECT * FROM invites WHERE code = $1', [
      req.params.code.toLowerCase(),
    ]);
    if (!invite) return fail(res, 404, 'That invite is not valid.');
    if (invite.expires_at && Number(invite.expires_at) <= now()) {
      return fail(res, 404, 'That invite has expired.');
    }
    if (invite.max_uses) {
      const used = await one('SELECT COUNT(*)::int AS n FROM invite_uses WHERE code = $1', [
        invite.code,
      ]);
      if ((used?.n ?? 0) >= invite.max_uses) {
        return fail(res, 404, 'That invite has reached its use limit.');
      }
    }

    const banned = await one('SELECT 1 AS banned FROM guild_bans WHERE guild_id = $1 AND user_id = $2', [
      invite.guild_id,
      req.user.id,
    ]);
    if (banned) return fail(res, 403, 'You are banned from this server.');
    // Only a new arrival uses the server's join budget. An existing member
    // clicking the invite again must not block the next real person.
    const alreadyMember = await one(
      'SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2',
      [invite.guild_id, req.user.id],
    );
    if (!alreadyMember) {
      const joinIp = req.clientIp ?? 'unknown';
      if (
        !rateLimit(`join-guild:${invite.guild_id}`, 60, 60_000) ||
        !rateLimit(`join-guild-ip:${invite.guild_id}:${joinIp}`, 25, 10 * 60_000)
      ) {
        return fail(res, 429, 'This server is taking a short break from new people.');
      }
    }

    let joined = false;
    try {
      await tx(async (client) => {
        const already = await client.query(
          'SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2',
          [invite.guild_id, req.user.id],
        );
        if (already.rowCount) return;
        // Lock the code while its use count is checked, so two people cannot
        // both pass a one-use limit before either row is written.
        const locked = await client.query('SELECT max_uses FROM invites WHERE code = $1 FOR UPDATE', [
          invite.code,
        ]);
        const maxUses = locked.rows[0]?.max_uses;
        if (maxUses) {
          const used = await client.query(
            'SELECT COUNT(*)::int AS n FROM invite_uses WHERE code = $1',
            [invite.code],
          );
          if ((used.rows[0]?.n ?? 0) >= maxUses) {
            const full = new Error('This invite has reached its use limit.');
            full.code = 'INVITE_FULL';
            throw full;
          }
        }
        await client.query(
          "INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)",
          [invite.guild_id, req.user.id, now()],
        );
        await client.query(
          'INSERT INTO invite_uses (code, guild_id, user_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
          [invite.code, invite.guild_id, req.user.id, now()],
        );
        joined = true;
      });
    } catch (error) {
      if (error?.code === 'INVITE_FULL') return fail(res, 404, error.message);
      throw error;
    }
    if (joined) {
      void bump('join');
      invalidateGuildCache(req.user.id);
      await deps.announceJoin?.(invite.guild_id, req.user.id);
      const joinedGuild = await guildPayload(invite.guild_id, req.user.id);
      await broadcastGuild(invite.guild_id, { type: 'guild:members', guildId: invite.guild_id });
      sendToUser(req.user.id, { type: 'guild:join', guild: joinedGuild });
      await sendToPeers(req.user.id, {
        type: 'presence',
        userId: req.user.id,
        status: getPresence(req.user.id),
        at: Date.now(),
      });
    }

    const guild = await guildPayload(invite.guild_id, req.user.id);
    res.json({ guild });
  });
}
