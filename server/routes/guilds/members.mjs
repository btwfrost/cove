import { all, one, run, tx } from '../../db.mjs';
import { noteVoiceEvictions, postEveryPeer } from '../../bus.mjs';
import { broadcastChannel, broadcastGuild } from '../../hub.mjs';
import { guildVoiceEntries, leaveGuildRooms } from '../../rooms.mjs';
import { mediaUrl } from '../../public.mjs';
import {
  ROLE_ADMIN,
  ROLE_MEMBER,
  ROLE_OWNER,
  assignableRole,
  guildAccess,
  permissionsFor,
} from '../../perms.mjs';
import { cleanNickname } from '../../names.mjs';
import { adminNeedsTwoFactor, moderationTarget } from './shared.mjs';

export function addGuildMemberRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
    auditLog,
    guildPayload,
  } = deps;

  // A server nickname overrides the account display name here only. People
  // may rename themselves; the owner or an admin may rename anyone except the
  // owner.
  router.patch('/guilds/:guildId/members/:userId/nickname', requireAuth, async (req, res) => {
    if (!rateLimit(`nickname:${req.user.id}`, 30, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const { guildId, userId } = req.params;
    const mine = await membership(guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const target = await one(
      `SELECT u.display_name, m.role, m.nickname
         FROM guild_members m JOIN users u ON u.id = m.user_id
        WHERE m.guild_id = $1 AND m.user_id = $2`,
      [guildId, userId],
    );
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (userId !== req.user.id) {
      const access = await guildAccess(guildId, req.user.id, 'manageGuild');
      if (!access.ok) return fail(res, access.status, access.error);
      const blocked = await adminNeedsTwoFactor(guildId, access, req.user);
      if (blocked) return fail(res, 403, blocked);
      if (target.role === ROLE_OWNER) {
        return fail(res, 403, 'Only the owner can change their own nickname.');
      }
    }

    const raw = req.body?.nickname;
    let nickname = null;
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      const checked = cleanNickname(raw);
      if (!checked.ok) return fail(res, 400, checked.error);
      nickname = checked.value;
    }
    await run('UPDATE guild_members SET nickname = $1 WHERE guild_id = $2 AND user_id = $3', [
      nickname,
      guildId,
      userId,
    ]);
    await auditLog(
      guildId,
      req.user.id,
      'nickname_update',
      userId,
      nickname || target.nickname || target.display_name,
      nickname ? `Nickname set to ${nickname}` : 'Nickname cleared',
    );
    await broadcastGuild(guildId, {
      type: 'guild:members',
      guildId,
      userId,
      nickname: true,
    });
    const row = await one(
      `SELECT u.*, m.role, m.nickname, t.until AS timeout_until
         FROM guild_members m
         JOIN users u ON u.id = m.user_id
         LEFT JOIN guild_timeouts t
           ON t.guild_id = m.guild_id AND t.user_id = m.user_id AND t.until > $3
        WHERE m.guild_id = $1 AND m.user_id = $2`,
      [guildId, userId, now()],
    );
    const bits = await permissionsFor(guildId, userId);
    const roleIds = (
      await all('SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ])
    ).map((entry) => entry.role_id);
    res.json({ ok: true, nickname, member: memberPayload(row, roleIds, bits?.bits) });
  });

  router.patch('/guilds/:guildId/members/:userId', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const role = assignableRole(String(req.body?.role ?? ''));
    if (!role) return fail(res, 400, 'Pick admin or member.');
    if (userId === req.user.id) return fail(res, 400, 'You cannot change your own role.');

    const target = await membership(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (target.role === ROLE_OWNER) {
      return fail(res, 400, 'The owner keeps that role. Transfer ownership instead.');
    }
    const targetUser = await one('SELECT is_bot FROM users WHERE id = $1', [userId]);
    if (targetUser?.is_bot && role === ROLE_ADMIN) {
      return fail(res, 400, 'A bot cannot be an admin. Keep bots as members.');
    }

    // Lock the membership row like voice admission, so a join cannot read the
    // old base role and commit after the eviction check has passed.
    await tx(async (client) => {
      await client.query(
        'SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE',
        [guildId, userId],
      );
      await client.query('UPDATE guild_members SET role = $1, pending_review = FALSE WHERE guild_id = $2 AND user_id = $3', [
        role,
        guildId,
        userId,
      ]);
      await client.query(
        'DELETE FROM guild_review_requests WHERE guild_id = $1 AND user_id = $2 AND status = \'pending\'',
        [guildId, userId],
      );
    });
    const named = await one('SELECT display_name FROM users WHERE id = $1', [userId]);
    await auditLog(
      guildId,
      req.user.id,
      'role_update',
      userId,
      named?.display_name ?? null,
      `${target.role} to ${role}`,
    );
    await afterMembershipChange(guildId, undefined, userId);

    const row = await one(
      `SELECT u.*, m.role, m.nickname FROM guild_members m JOIN users u ON u.id = m.user_id
        WHERE m.guild_id = $1 AND m.user_id = $2`,
      [guildId, userId],
    );
    const mine = await permissionsFor(guildId, userId);
    const roleIds = (
      await all('SELECT role_id FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ])
    ).map((entry) => entry.role_id);
    res.json({ ok: true, member: memberPayload(row, roleIds, mine?.bits) });
  });

  router.delete('/guilds/:guildId/members/:userId', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'kickMembers');
    if (!access.ok) return fail(res, access.status, access.error);

    const blocked = await adminNeedsTwoFactor(guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);

    const target = await membership(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (target.role === ROLE_OWNER) {
      return fail(res, 400, 'The owner cannot be removed. Transfer ownership first.');
    }
    if (userId === req.user.id) return fail(res, 400, 'Use Leave to exit a server yourself.');
    // An admin may only remove plain members; admin-vs-admin is the owner's call.
    if (access.role === ROLE_ADMIN && target.role !== ROLE_MEMBER) {
      return fail(res, 403, 'Only the owner can remove another admin.');
    }

    const named = await one('SELECT display_name FROM users WHERE id = $1', [userId]);
    await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
    await auditLog(guildId, req.user.id, 'kick', userId, named?.display_name ?? null);
    await afterMembershipChange(guildId, userId);
    res.json({ ok: true });
  });

  /* -------------------------------------------------------------- moderation */

  const TIMEOUT_CHOICES = [0, 60, 300, 1440, 10080, 40320];

  router.patch('/guilds/:guildId/members/:userId/timeout', requireAuth, async (req, res) => {
    if (!rateLimit(`moderate:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const { guildId, userId } = req.params;
    const found = await moderationTarget(guildId, req.user.id, userId, 'timeoutMembers', req.user);
    if (found.error) return fail(res, found.error.status, found.error.message);

    const minutes = Number(req.body?.minutes);
    if (!TIMEOUT_CHOICES.includes(minutes)) {
      return fail(res, 400, 'Pick 1 hour, 5 hours, 1 day, 1 week or 4 weeks.');
    }
    const until = minutes === 0 ? null : now() + minutes * 60_000;
    // Lock the membership row like voice admission. A timeout commit and a
    // join are then ordered, so the join either sees the timeout or is evicted.
    await tx(async (client) => {
      await client.query(
        'SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE',
        [guildId, userId],
      );
      if (until) {
        await client.query(
          `INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (guild_id, user_id) DO UPDATE SET
             until = $3, moderator_id = $4, created_at = $5`,
          [guildId, userId, until, req.user.id, now()],
        );
      } else {
        await client.query('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [
          guildId,
          userId,
        ]);
      }
    });

    // A timed-out person must also leave voice. They can rejoin when it ends.
    if (until) {
      const captured = await guildVoiceEntries(guildId, userId);
      const leftRooms = await leaveGuildRooms(userId, guildId);
      noteVoiceEvictions(leftRooms.length);
      for (const entry of captured.entries) {
        await broadcastChannel(entry.channelId, guildId, {
          type: 'voice:leave',
          channelId: entry.channelId,
          userId,
        });
      }
      void postEveryPeer('/internal/evict-voice', { guildId, userId }).catch(() => undefined);
    }

    const reason = clean(req.body?.reason, 200) || null;
    await auditLog(
      guildId,
      req.user.id,
      minutes === 0 ? 'timeout_clear' : 'timeout',
      userId,
      found.target.display_name,
      minutes === 0 ? null : reason || `${minutes} minutes`,
    );
    await broadcastGuild(guildId, { type: 'guild:members', guildId });
    res.json({ ok: true, timeoutUntil: until });
  });

  router.get('/guilds/:guildId/bans', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'banMembers');
    if (!access.ok) return fail(res, access.status, access.error);
    const rows = await all(
      `SELECT b.user_id, b.reason, b.created_at, b.banned_by,
              u.username, u.display_name, u.avatar_color, u.avatar_media_id,
              actor.display_name AS actor_name
         FROM guild_bans b
         JOIN users u ON u.id = b.user_id
         LEFT JOIN users actor ON actor.id = b.banned_by
        WHERE b.guild_id = $1
        ORDER BY b.created_at DESC LIMIT 100`,
      [req.params.guildId],
    );
    res.json({
      bans: rows.map((row) => ({
        userId: row.user_id,
        username: row.username,
        displayName: row.display_name,
        avatarColor: row.avatar_color,
        avatarUrl: mediaUrl(row.avatar_media_id),
        reason: row.reason ?? null,
        bannedBy: row.actor_name ?? null,
        createdAt: row.created_at,
      })),
    });
  });

  router.put('/guilds/:guildId/bans/:userId', requireAuth, async (req, res) => {
    if (!rateLimit(`moderate:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const { guildId, userId } = req.params;
    const found = await moderationTarget(guildId, req.user.id, userId, 'banMembers', req.user);
    if (found.error) return fail(res, found.error.status, found.error.message);

    const reason = clean(req.body?.reason, 300) || null;
    await run(
      `INSERT INTO guild_bans (guild_id, user_id, banned_by, reason, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET
         banned_by = $3, reason = $4, created_at = $5`,
      [guildId, userId, req.user.id, reason, now()],
    );
    await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
    // A ban replaces the timeout: an unban starts the person fresh.
    await run('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
    await auditLog(guildId, req.user.id, 'ban', userId, found.target.display_name, reason);
    // This removes them from voice and tells them the server is gone.
    await afterMembershipChange(guildId, userId);
    res.json({ ok: true });
  });

  router.delete('/guilds/:guildId/bans/:userId', requireAuth, async (req, res) => {
    if (!rateLimit(`moderate:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'banMembers');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);

    const row = await one(
      `SELECT b.user_id, u.display_name FROM guild_bans b
         JOIN users u ON u.id = b.user_id
        WHERE b.guild_id = $1 AND b.user_id = $2`,
      [guildId, userId],
    );
    if (!row) return fail(res, 404, 'That person is not banned.');
    await run('DELETE FROM guild_bans WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
    await auditLog(guildId, req.user.id, 'unban', userId, row.display_name);
    res.json({ ok: true });
  });

  router.get('/guilds/:guildId/audit', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const before = Number(req.query.before);
    const rows = await all(
      `SELECT a.*, u.display_name AS actor_name
         FROM guild_audit a
         LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.guild_id = $1${Number.isFinite(before) && before > 0 ? ' AND a.created_at < $2' : ''}
        ORDER BY a.created_at DESC LIMIT 100`,
      Number.isFinite(before) && before > 0
        ? [req.params.guildId, before]
        : [req.params.guildId],
    );
    res.json({
      entries: rows.map((row) => ({
        id: row.id,
        action: row.action,
        actor: { id: row.actor_id ?? null, name: row.actor_name ?? 'Someone' },
        target: row.target_name
          ? { id: row.target_id ?? null, name: row.target_name }
          : null,
        note: row.note ?? null,
        createdAt: row.created_at,
      })),
    });
  });

  router.post('/guilds/:guildId/transfer', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const guild = await one('SELECT * FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');
    if (guild.owner_id !== req.user.id) {
      return fail(res, 403, 'Only the owner can hand over this server.');
    }

    const userId = String(req.body?.userId ?? '');
    if (userId === req.user.id) return fail(res, 400, 'You already own this server.');
    const target = await membership(guildId, userId);
    if (!target) return fail(res, 400, 'Pick someone who is in this server.');
    const targetUser = await one('SELECT is_bot, display_name FROM users WHERE id = $1', [userId]);
    if (targetUser?.is_bot) return fail(res, 400, 'A bot cannot own a server.');

    await tx(async (client) => {
      await client.query(
        'UPDATE guild_members SET role = $1, pending_review = FALSE WHERE guild_id = $2 AND user_id = $3',
        [ROLE_ADMIN, guildId, req.user.id],
      );
      await client.query(
        'UPDATE guild_members SET role = $1, pending_review = FALSE WHERE guild_id = $2 AND user_id = $3',
        [ROLE_OWNER, guildId, userId],
      );
      await client.query(
        "DELETE FROM guild_review_requests WHERE guild_id = $1 AND status = 'pending' AND user_id IN ($2, $3)",
        [guildId, req.user.id, userId],
      );
      await client.query('UPDATE guilds SET owner_id = $1 WHERE id = $2', [userId, guildId]);
    });
    await auditLog(guildId, req.user.id, 'transfer', userId, targetUser?.display_name ?? null);
    await afterMembershipChange(guildId, undefined, true);

    const mine = await guildPayload(guildId, req.user.id);
    res.json({ ok: true, guild: mine });
  });
}
