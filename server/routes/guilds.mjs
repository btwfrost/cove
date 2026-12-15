import crypto from 'node:crypto';
import { AVATAR_COLORS, all, one, pickColor, run, tx } from '../db.mjs';
import {
  DUMMY_HASH,
  createSession,
  createUser,
  destroySession,
  readToken,
  requireAuth,
  setSessionCookie,
  clearSessionCookie,
  userByToken,
  verifyPassword,
} from '../auth.mjs';
import {
  broadcastChannel,
  broadcastGuild,
  getPresence,
  hasSockets,
  sendToPeers,
  sendToUser,
} from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { invalidateGuildCache, leaveGuildRooms, leaveGuildRoomsAll } from '../rooms.mjs';
import { forgetDirectory } from '../directory.mjs';
import { planMaxGuilds } from '../billing.mjs';
import { bump } from '../metrics.mjs';
import { DIRECTORY_TAGS, cleanTags } from '../directoryTags.mjs';
import { cachedIceServers } from '../rtc.mjs';
import { postEveryPeer } from '../bus.mjs';
import { turnstileEnabled, turnstileSiteKey, verifyTurnstile } from '../turnstile.mjs';
import {
  areFriends,
  friendList,
  friendshipBetween,
  relationFor,
  requestsFor,
} from '../friends.mjs';
import {
  dmForUser,
  dmList,
  dmPayload,
  openDm,
  otherMember,
  recentDmMessages,
  shapeDmMessage,
} from '../dm.mjs';
import { mediaUrl, publicUser } from '../public.mjs';
import { forgetMediaObject } from '../mediaStore.mjs';
import {
  NAME_POLICY,
  cleanChannelName,
  cleanDisplayName,
  cleanGuildName,
  cleanRoleName,
  cleanUsername,
  cleanVoiceName,
} from '../names.mjs';
import {
  BITS,
  CUSTOM_PERMISSIONS,
  ROLE_ADMIN,
  ROLE_MEMBER,
  ROLE_OWNER,
  assignableRole,
  baseBits,
  bitsFromNames,
  channelAccess,
  guildAccess,
  namesFromBits,
  needsAdminTwoFactor,
  permissionsFor,
  forgetPermissions,
} from '../perms.mjs';
import {
  generateSecret,
  hashRecovery,
  otpauthUrl,
  recoveryCodes,
  takeRecovery,
  verifyTotp,
} from '../totp.mjs';


/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addGuildRoutes(router, deps) {
  // A change to roles, channels or members can change a cached answer. Clear
  // the permission cache after a write that can change access.
  //
  // This router is shared with the message routes, so a blanket clear would
  // run after every chat message and throw away the whole cache: every
  // message then re-read the permissions of every member in the server. That
  // cost grows with the server, and a busy chat tipped into seconds per
  // message. Chat and read markers cannot change access, so they are skipped.
  const CHAT_ONLY =
    /^\/channels\/[^/]+\/(messages|typing|read)(\/|$)|^\/messages\/[^/]+(\/|$)/;
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (CHAT_ONLY.test(req.path)) return next();
    // Clear whatever the answer is. A handler may change access and then
    // fail, and a 500 must not leave the old allow in place for 15 s. A
    // failed write only makes the next read slower, never wrong.
    res.on('finish', forgetPermissions);
    res.on('close', forgetPermissions);
    next();
  });
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    contactText,
    ownsMedia,
    roleColor,
    parsePermissions,
    shapeRole,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
    auditLog,
    channelFor,
    acceptSecondFactor,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    guildPayload,
    newInvite,
    createGuildFor,
    MAX_MESSAGE,
    MAX_IMAGE,
    UUID,
    IMAGE_KINDS,
    CONTACT_TOPICS,
    MAX_NOTE,
    REPORT_REASONS,
  } = deps;


  /**
   * When the owner has turned the rule on, an admin without two-factor may not
   * kick people or delete channels. The owner is never blocked, and a plain
   * member's own permission error stays exactly as it was.
   */
  async function adminNeedsTwoFactor(guildId, access, user) {
    return needsAdminTwoFactor(guildId, access, user);
  }

  /**
   * The person a moderator may act on, with the same limits as a kick: not
   * themselves, not the owner, and an admin or made-role moderator may only
   * act on plain members.
   */
  async function moderationTarget(guildId, actorId, targetId, permission, actor) {
    const access = await guildAccess(guildId, actorId, permission);
    if (!access.ok) return { error: { status: access.status, message: access.error } };
    const blocked = await adminNeedsTwoFactor(guildId, access, actor);
    if (blocked) return { error: { status: 403, message: blocked } };
    if (targetId === actorId) return { error: { status: 400, message: 'You cannot moderate yourself.' } };

    const target = await one(
      `SELECT m.role, u.display_name, u.username
         FROM guild_members m JOIN users u ON u.id = m.user_id
        WHERE m.guild_id = $1 AND m.user_id = $2`,
      [guildId, targetId],
    );
    if (!target) return { error: { status: 404, message: 'That person is not in this server.' } };
    if (target.role === ROLE_OWNER) {
      return { error: { status: 400, message: 'The owner cannot be moderated.' } };
    }
    if (access.role !== ROLE_OWNER && target.role !== ROLE_MEMBER) {
      return { error: { status: 403, message: 'Only the owner can moderate another admin.' } };
    }
    return { access, target };
  }

  /* ----------------------------------------------------------------- guilds */

  router.post('/guilds', requireAuth, async (req, res) => {
    const checked = cleanGuildName(req.body?.name);
    if (!checked.ok) return fail(res, 400, checked.error);
    const name = checked.value;
    const iconColor = /^#[0-9a-fA-F]{6}$/.test(String(req.body?.iconColor))
      ? String(req.body.iconColor)
      : pickColor(name);
    const maxServers = planMaxGuilds(req.user.plan);
    const owned = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [
      req.user.id,
    ]);
    if ((owned?.n ?? 0) >= maxServers) {
      return fail(
        res,
        400,
        `Your plan allows ${maxServers} servers. Delete one or upgrade to make another.`,
      );
    }
    const id = await createGuildFor(req.user.id, name, iconColor);
    const guild = await guildPayload(id, req.user.id);
    res.status(201).json({ guild });
  });

  router.patch('/guilds/:guildId', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(guildId, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    let name = null;
    if (String(req.body?.name ?? '').trim() !== '') {
      const checked = cleanGuildName(req.body.name);
      if (!checked.ok) return fail(res, 400, checked.error);
      name = checked.value;
    }
    const iconColor = /^#[0-9a-fA-F]{6}$/.test(String(req.body?.iconColor))
      ? String(req.body.iconColor)
      : null;
    if (req.body && 'requireAdmin2fa' in req.body) {
      if (access.role !== ROLE_OWNER) {
        return fail(res, 403, 'Only the owner can change this rule.');
      }
      await run('UPDATE guilds SET require_admin_2fa = $1 WHERE id = $2', [
        Boolean(req.body.requireAdmin2fa),
        guildId,
      ]);
    }

    if (name) await run('UPDATE guilds SET name = $1 WHERE id = $2', [name, guildId]);
    if (iconColor)
      await run('UPDATE guilds SET icon_color = $1 WHERE id = $2', [iconColor, guildId]);
    if (req.body && 'iconMediaId' in req.body) {
      const value = req.body.iconMediaId;
      if (value === null || value === '') {
        await run('UPDATE guilds SET icon_media_id = NULL WHERE id = $1', [guildId]);
      } else if (typeof value === 'string' && UUID.test(value)) {
        const picture = await one('SELECT kind FROM media WHERE id = $1 AND owner_id = $2', [
          value,
          req.user.id,
        ]);
        if (!picture || picture.kind !== 'icon') {
          return fail(res, 400, 'That image is not a server icon.');
        }
        await run('UPDATE guilds SET icon_media_id = $1 WHERE id = $2', [value, guildId]);
      } else {
        return fail(res, 400, 'That image is not valid.');
      }
    }

    if (req.body && 'welcomeChannelId' in req.body) {
      const value = req.body.welcomeChannelId;
      if (value === null || value === '') {
        await run('UPDATE guilds SET welcome_channel_id = NULL WHERE id = $1', [guildId]);
      } else if (typeof value === 'string' && UUID.test(value)) {
        const channel = await one(
          "SELECT id FROM channels WHERE id = $1 AND guild_id = $2 AND type = 'text'",
          [value, guildId],
        );
        if (!channel) return fail(res, 400, 'Pick a text channel in this server.');
        await run('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [value, guildId]);
      } else {
        return fail(res, 400, 'That welcome channel is not valid.');
      }
    }
    if (req.body && 'welcomeMessage' in req.body) {
      const value = clean(req.body.welcomeMessage, 200) || null;
      await run('UPDATE guilds SET welcome_message = $1 WHERE id = $2', [value, guildId]);
    }

    const guild = await guildPayload(guildId, req.user.id);
    // Send only the id. Each member then loads their own view, so a hidden
    // channel never appears in another member's payload.
    await broadcastGuild(guildId, { type: 'guild:update', guildId });
    res.json({ guild });
  });

  router.get('/guilds/:guildId/admin-2fa', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const row = await one('SELECT require_admin_2fa FROM guilds WHERE id = $1', [req.params.guildId]);
    res.json({ requireAdmin2fa: Boolean(row?.require_admin_2fa) });
  });

  router.patch('/guilds/:guildId/admin-2fa', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    if (access.role !== ROLE_OWNER) {
      return fail(res, 403, 'Only the owner can change this rule.');
    }
    await run('UPDATE guilds SET require_admin_2fa = $1 WHERE id = $2', [
      Boolean(req.body?.require),
      req.params.guildId,
    ]);
    const guild = await guildPayload(req.params.guildId, req.user.id);
    await broadcastGuild(req.params.guildId, { type: 'guild:update', guildId: req.params.guildId });
    res.json({ ok: true, requireAdmin2fa: Boolean(req.body?.require) });
  });

  router.delete('/guilds/:guildId', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const guild = await one('SELECT * FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');
    if (guild.owner_id !== req.user.id)
      return fail(res, 403, 'Only the owner can delete this server.');

    for (const entry of await leaveGuildRoomsAll(guildId)) {
      await broadcastGuild(guildId, {
        type: 'voice:leave',
        channelId: entry.channelId,
        userId: entry.userId,
      });
    }
    await broadcastGuild(guildId, { type: 'guild:delete', guildId });
    await run('DELETE FROM guilds WHERE id = $1', [guildId]);
    invalidateGuildCache();
    void postEveryPeer('/internal/evict-voice', { guildId }).catch(() => undefined);
    res.json({ ok: true });
  });

  router.post('/guilds/:guildId/leave', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const mine = await membership(guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');

    // A bot must never become the owner by accident. Only people count when
    // the owner leaves and the server picks the next owner.
    const members = await all(
      `SELECT m.user_id, u.is_bot FROM guild_members m JOIN users u ON u.id = m.user_id
        WHERE m.guild_id = $1 ORDER BY m.joined_at`,
      [guildId],
    );
    const people = members.filter((member) => !member.is_bot);

    if (people.length <= 1) {
      for (const entry of await leaveGuildRoomsAll(guildId)) {
        await broadcastGuild(guildId, {
          type: 'voice:leave',
          channelId: entry.channelId,
          userId: entry.userId,
        });
      }
      await broadcastGuild(guildId, { type: 'guild:delete', guildId });
      await run('DELETE FROM guilds WHERE id = $1', [guildId]);
      void postEveryPeer('/internal/evict-voice', { guildId }).catch(() => undefined);
    } else {
      await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        req.user.id,
      ]);
      await run('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        req.user.id,
      ]);
      for (const roomId of await leaveGuildRooms(req.user.id, guildId)) {
        await broadcastChannel(roomId, guildId, {
          type: 'voice:leave',
          channelId: roomId,
          userId: req.user.id,
        });
      }
      if (mine.role === 'owner') {
        const next = people.find((m) => m.user_id !== req.user.id);
        await run(
          "UPDATE guild_members SET role = 'owner' WHERE guild_id = $1 AND user_id = $2",
          [guildId, next.user_id],
        );
        await run('UPDATE guilds SET owner_id = $1 WHERE id = $2', [next.user_id, guildId]);
      }
      await broadcastGuild(guildId, { type: 'guild:members', guildId });
      sendToUser(req.user.id, { type: 'guild:removed', guildId });
      void postEveryPeer('/internal/evict-voice', { guildId, userId: req.user.id }).catch(
        () => undefined,
      );
    }
    invalidateGuildCache();
    res.json({ ok: true });
  });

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

  /* -------------------------------------------------------------- directory */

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

  /* -------------------------------------------------------- members and roles */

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

    await run('UPDATE guild_members SET role = $1 WHERE guild_id = $2 AND user_id = $3', [
      role,
      guildId,
      userId,
    ]);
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
      `SELECT u.*, m.role FROM guild_members m JOIN users u ON u.id = m.user_id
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
    if (until) {
      await run(
        `INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET
           until = $3, moderator_id = $4, created_at = $5`,
        [guildId, userId, until, req.user.id, now()],
      );
    } else {
      await run('DELETE FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ]);
    }

    // A timed-out person must also leave voice. They can rejoin when it ends.
    if (until) {
      for (const roomId of await leaveGuildRooms(userId, guildId)) {
        await broadcastChannel(roomId, guildId, {
          type: 'voice:leave',
          channelId: roomId,
          userId,
        });
      }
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
        'UPDATE guild_members SET role = $1 WHERE guild_id = $2 AND user_id = $3',
        [ROLE_ADMIN, guildId, req.user.id],
      );
      await client.query(
        'UPDATE guild_members SET role = $1 WHERE guild_id = $2 AND user_id = $3',
        [ROLE_OWNER, guildId, userId],
      );
      await client.query('UPDATE guilds SET owner_id = $1 WHERE id = $2', [userId, guildId]);
    });
    await auditLog(guildId, req.user.id, 'transfer', userId, targetUser?.display_name ?? null);
    await afterMembershipChange(guildId, undefined, true);

    const mine = await guildPayload(guildId, req.user.id);
    res.json({ ok: true, guild: mine });
  });

  /* ----------------------------------------------------------- made roles */

  router.get('/guilds/:guildId/roles', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const mine = await permissionsFor(guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const guild = await guildPayload(guildId, req.user.id);
    res.json({ roles: guild.roles });
  });

  router.post('/guilds/:guildId/roles', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const checkedRole = cleanRoleName(req.body?.name);
    if (!checkedRole.ok) return fail(res, 400, checkedRole.error);
    const name = checkedRole.value;
    const parsed = parsePermissions(req.body?.permissions);
    if (!parsed.ok) return fail(res, 400, `A made role cannot have ${parsed.bad}.`);

    const count = await one('SELECT COUNT(*)::int AS n FROM guild_roles WHERE guild_id = $1', [guildId]);
    if ((count?.n ?? 0) >= 20) return fail(res, 400, 'A server can have 20 made roles.');

    const top = await one(
      'SELECT COALESCE(MAX(position), 100) AS top FROM guild_roles WHERE guild_id = $1',
      [guildId],
    );
    const id = crypto.randomUUID();
    await run(
      'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        id,
        guildId,
        name,
        roleColor(req.body?.color),
        bitsFromNames(parsed.names),
        (top?.top ?? 100) + 10,
        req.body?.hoist === true,
        now(),
      ],
    );
    await auditLog(guildId, req.user.id, 'role_create', id, name);
    await afterMembershipChange(guildId);

    const row = await one('SELECT * FROM guild_roles WHERE id = $1', [id]);
    res.status(201).json({ role: shapeRole(row, 0) });
  });

  // The member list puts the highest role first. A list from the owner sets
  // that order. Every made role must appear once, so a stale page cannot hide
  // or invent one.
  router.put('/guilds/:guildId/roles/order', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    if (!Array.isArray(req.body?.ids)) return fail(res, 400, 'Send the role order.');
    const ids = [...new Set(req.body.ids.map((value) => String(value)))];
    const rows = await all('SELECT id FROM guild_roles WHERE guild_id = $1', [guildId]);
    if (ids.length !== rows.length || rows.some((row) => !ids.includes(row.id))) {
      return fail(res, 400, 'Send every made role once.');
    }
    await tx(async (client) => {
      for (let index = 0; index < ids.length; index += 1) {
        await client.query('UPDATE guild_roles SET position = $1 WHERE id = $2 AND guild_id = $3', [
          (ids.length - index) * 10,
          ids[index],
          guildId,
        ]);
      }
    });
    await auditLog(guildId, req.user.id, 'role_order', null, null, `${ids.length} made roles`);
    await afterMembershipChange(guildId, undefined, true);
    res.json({ ok: true, ids });
  });

  router.patch('/guilds/:guildId/roles/:roleId', requireAuth, async (req, res) => {
    const { guildId, roleId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const row = await one('SELECT * FROM guild_roles WHERE id = $1 AND guild_id = $2', [roleId, guildId]);
    if (!row) return fail(res, 404, 'That role is not in this server.');

    let name = row.name;
    if (req.body?.name !== undefined) {
      const checkedRole = cleanRoleName(req.body.name);
      if (!checkedRole.ok) return fail(res, 400, checkedRole.error);
      name = checkedRole.value;
    }
    const parsed =
      req.body?.permissions === undefined
        ? { ok: true, names: namesFromBits(row.permissions) }
        : parsePermissions(req.body.permissions);
    if (!parsed.ok) return fail(res, 400, `A made role cannot have ${parsed.bad}.`);

    await run(
      'UPDATE guild_roles SET name = $1, color = $2, permissions = $3, hoist = $4 WHERE id = $5',
      [
        name,
        req.body?.color === undefined ? row.color : roleColor(req.body.color),
        bitsFromNames(parsed.names),
        req.body?.hoist === undefined ? Boolean(row.hoist) : req.body.hoist === true,
        roleId,
      ],
    );
    await auditLog(guildId, req.user.id, 'role_edit', roleId, name);
    await afterMembershipChange(guildId, undefined, true);

    const used = await one(
      'SELECT COUNT(*)::int AS n FROM guild_member_roles WHERE guild_id = $1 AND role_id = $2',
      [guildId, roleId],
    );
    const updated = await one('SELECT * FROM guild_roles WHERE id = $1', [roleId]);
    res.json({ role: shapeRole(updated, used?.n ?? 0) });
  });

  router.delete('/guilds/:guildId/roles/:roleId', requireAuth, async (req, res) => {
    const { guildId, roleId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const role = await one('SELECT name FROM guild_roles WHERE id = $1 AND guild_id = $2', [
      roleId,
      guildId,
    ]);
    if (!role) return fail(res, 404, 'That role is not in this server.');
    await run('DELETE FROM guild_roles WHERE id = $1 AND guild_id = $2', [roleId, guildId]);
    await auditLog(guildId, req.user.id, 'role_delete', roleId, role.name);
    await afterMembershipChange(guildId, undefined, true);
    res.json({ ok: true });
  });

  router.put('/guilds/:guildId/members/:userId/roles', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const target = await permissionsFor(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (!Array.isArray(req.body?.roleIds)) return fail(res, 400, 'Send a list of role ids.');

    const wanted = [...new Set(req.body.roleIds.map((value) => String(value)))];
    if (wanted.length > 20) return fail(res, 400, 'Too many roles for one person.');
    const targetUser = await one('SELECT is_bot FROM users WHERE id = $1', [userId]);
    if (targetUser?.is_bot && wanted.length > 0) {
      return fail(res, 400, 'A bot cannot be given a role.');
    }
    if (wanted.length > 0) {
      const known = await all(
        'SELECT id FROM guild_roles WHERE guild_id = $1 AND id = ANY($2::text[])',
        [guildId, wanted],
      );
      if (known.length !== wanted.length) return fail(res, 400, 'That role is not in this server.');
    }

    await tx(async (client) => {
      await client.query('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ]);
      for (const roleId of wanted) {
        await client.query(
          'INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)',
          [guildId, userId, roleId],
        );
      }
    });
    const named = await one('SELECT display_name FROM users WHERE id = $1', [userId]);
    await auditLog(
      guildId,
      req.user.id,
      'roles_update',
      userId,
      named?.display_name ?? null,
      `${wanted.length} role${wanted.length === 1 ? '' : 's'}`,
    );
    await afterMembershipChange(guildId, undefined, userId);
    res.json({ ok: true, roleIds: wanted });
  });

  /* --------------------------------------------------------------- emoji */

  // One picture per name. The name is what a message types between two
  // colons, so it stays short, lowercase and free of spaces.
  const EMOJI_NAME = /^[a-z0-9_]{2,24}$/;
  const MAX_EMOJIS = 50;

  router.get('/guilds/:guildId/emojis', requireAuth, async (req, res) => {
    const mine = await membership(req.params.guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const rows = await all(
      `SELECT id, name, media_id, uses, position, created_at
         FROM guild_emojis WHERE guild_id = $1
        ORDER BY position, name LIMIT $2`,
      [req.params.guildId, MAX_EMOJIS],
    );
    res.json({
      emojis: rows.map((row) => ({
        id: row.id,
        name: row.name,
        url: `/api/media/${row.media_id}`,
        uses: row.uses,
        position: row.position,
        createdAt: row.created_at,
      })),
    });
  });

  router.post('/guilds/:guildId/emojis', requireAuth, async (req, res) => {
    if (!rateLimit(`emoji:${req.user.id}`, 20, 60 * 60_000)) {
      return fail(res, 429, 'Too many changes. Try again later.');
    }
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);

    const name = String(req.body?.name ?? '').trim().toLowerCase();
    if (!EMOJI_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 24 letters, numbers or underscores, like party_parrot.');
    }
    const mediaId = String(req.body?.mediaId ?? '');
    if (!UUID.test(mediaId)) return fail(res, 400, 'Upload the emoji picture first.');

    const picture = await one('SELECT owner_id, kind, mime FROM media WHERE id = $1', [mediaId]);
    if (!picture || picture.owner_id !== req.user.id || picture.kind !== 'emoji') {
      return fail(res, 400, 'That upload is not an emoji picture.');
    }
    if (!String(picture.mime).startsWith('image/')) {
      return fail(res, 400, 'A custom emoji must be a picture.');
    }

    const count = await one('SELECT count(*)::int AS n FROM guild_emojis WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    if ((count?.n ?? 0) >= MAX_EMOJIS) {
      return fail(res, 400, `A server can hold ${MAX_EMOJIS} custom emoji. Remove one first.`);
    }

    const id = crypto.randomUUID();
    const last = await one(
      'SELECT COALESCE(MAX(position), 0) AS top FROM guild_emojis WHERE guild_id = $1',
      [req.params.guildId],
    );
    try {
      await run(
        `INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, req.params.guildId, name, mediaId, req.user.id, now(), (last?.top ?? 0) + 1],
      );
    } catch {
      return fail(res, 409, 'That name is already taken in this server.');
    }

    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.status(201).json({ emoji: { id, name, url: `/api/media/${mediaId}` } });
  });

  router.patch('/guilds/:guildId/emojis/:emojiId', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const name = String(req.body?.name ?? '').trim().toLowerCase();
    if (!EMOJI_NAME.test(name)) {
      return fail(res, 400, 'Use 2 to 24 letters, numbers or underscores, like party_parrot.');
    }
    const row = await one('SELECT id FROM guild_emojis WHERE id = $1 AND guild_id = $2', [
      req.params.emojiId,
      req.params.guildId,
    ]);
    if (!row) return fail(res, 404, 'That emoji is gone.');
    try {
      await run('UPDATE guild_emojis SET name = $1 WHERE id = $2', [name, row.id]);
    } catch {
      return fail(res, 409, 'That name is already taken in this server.');
    }
    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.json({ ok: true, name });
  });

  // The emoji panel sends the whole order after a move. Every id must belong
  // to this server, so a stranger's id cannot be given a position here.
  router.put('/guilds/:guildId/emojis/order', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    if (!ids.length) return fail(res, 400, 'Send the emoji order.');
    const rows = await all('SELECT id FROM guild_emojis WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    const owned = new Set(rows.map((row) => row.id));
    if (
      new Set(ids).size !== ids.length ||
      ids.some((id) => !owned.has(id)) ||
      ids.length !== owned.size
    ) {
      return fail(res, 400, 'That order does not match this server.');
    }
    await tx(async (client) => {
      for (const [index, id] of ids.entries()) {
        await client.query('UPDATE guild_emojis SET position = $1 WHERE id = $2', [index + 1, id]);
      }
    });
    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.json({ ok: true });
  });

  router.delete('/guilds/:guildId/emojis/:emojiId', requireAuth, async (req, res) => {
    const access = await guildAccess(req.params.guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(req.params.guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const row = await one(
      'SELECT media_id FROM guild_emojis WHERE id = $1 AND guild_id = $2',
      [req.params.emojiId, req.params.guildId],
    );
    if (!row) return fail(res, 404, 'That emoji is already gone.');
    await run('DELETE FROM guild_emojis WHERE id = $1 AND guild_id = $2', [
      req.params.emojiId,
      req.params.guildId,
    ]);
    // The same picture can be used by two servers if its owner added it to
    // both. Only remove the upload when no other emoji points at it.
    const still = await one(
      `SELECT 1 AS ok WHERE
         EXISTS (SELECT 1 FROM guild_emojis WHERE media_id = $1)
         OR EXISTS (SELECT 1 FROM guilds WHERE icon_media_id = $1)
         OR EXISTS (SELECT 1 FROM users WHERE avatar_media_id = $1 OR banner_media_id = $1 OR background_media_id = $1)`,
      [row.media_id],
    );
    if (!still) {
      const picture = await one('SELECT id, url FROM media WHERE id = $1', [row.media_id]);
      if (picture) {
        try {
          // The bucket object goes first. If the store refuses, the row stays
          // so the daily prune can try again; deleting it now would leave an
          // object that nothing ever points at.
          await forgetMediaObject(picture);
          await run('DELETE FROM media WHERE id = $1', [picture.id]);
        } catch {
          /* the prune retries tomorrow */
        }
      }
    }
    await broadcastGuild(req.params.guildId, { type: 'guild:emojis', guildId: req.params.guildId });
    res.json({ ok: true });
  });

  /* ------------------------------------------------------------ templates */

  async function snapshotLayout(guildId) {
    const categories = await all(
      'SELECT id, name, position FROM channel_categories WHERE guild_id = $1 ORDER BY position, created_at',
      [guildId],
    );
    const categoryIndex = new Map(categories.map((row, index) => [row.id, index]));
    const channels = await all(
      'SELECT name, type, topic, position, slowmode_seconds, category_id FROM channels WHERE guild_id = $1 ORDER BY position, created_at',
      [guildId],
    );
    const roles = await all(
      'SELECT name, color, permissions, position, hoist FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at',
      [guildId],
    );
    return {
      categories: categories.map((row) => ({ name: row.name, position: row.position })),
      channels: channels.map((row) => ({
        name: row.name,
        type: row.type,
        topic: row.topic ?? '',
        position: row.position,
        slowmode: row.slowmode_seconds ?? 0,
        categoryIndex: row.category_id ? categoryIndex.get(row.category_id) ?? null : null,
      })),
      roles: roles.map((row) => ({
        name: row.name,
        color: row.color,
        permissions: Number(row.permissions) || 0,
        position: row.position,
        hoist: Boolean(row.hoist),
      })),
    };
  }

  router.post('/guilds/:guildId/template', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const guild = await one('SELECT name FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');
    const checked = cleanGuildName(req.body?.name ?? guild.name);
    if (!checked.ok) return fail(res, 400, checked.error);
    const id = crypto.randomUUID();
    const created = now();
    await run(
      'INSERT INTO guild_templates (id, owner_id, name, structure, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, req.user.id, checked.value, JSON.stringify(await snapshotLayout(guildId)), created],
    );
    res.status(201).json({ template: { id, name: checked.value, createdAt: created } });
  });

  router.get('/templates', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT id, name, created_at FROM guild_templates WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id],
    );
    res.json({
      templates: rows.map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at })),
    });
  });

  router.post('/templates/:id/apply', requireAuth, async (req, res) => {
    const row = await one(
      'SELECT * FROM guild_templates WHERE id = $1 AND owner_id = $2',
      [req.params.id, req.user.id],
    );
    if (!row) return fail(res, 404, 'That template is not yours.');
    const maxServers = planMaxGuilds(req.user.plan);
    const owned = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [
      req.user.id,
    ]);
    if ((owned?.n ?? 0) >= maxServers) {
      return fail(
        res,
        400,
        `Your plan allows ${maxServers} servers. Delete one or upgrade to make another.`,
      );
    }
    let structure = row.structure;
    if (typeof structure === 'string') {
      try {
        structure = JSON.parse(structure);
      } catch {
        return fail(res, 400, 'That template is damaged.');
      }
    }
    if (!structure || !Array.isArray(structure.channels)) {
      return fail(res, 400, 'That template is damaged.');
    }
    const guildId = await createGuildFor(req.user.id, row.name, pickColor(row.id));
    try {
      await tx(async (client) => {
      await client.query('DELETE FROM channels WHERE guild_id = $1', [guildId]);
      await client.query('DELETE FROM channel_categories WHERE guild_id = $1', [guildId]);
      await client.query('DELETE FROM guild_roles WHERE guild_id = $1', [guildId]);
      const categoryIds = [];
      for (const category of Array.isArray(structure.categories) ? structure.categories : []) {
        const name = clean(String(category?.name ?? ''), 40);
        if (!name) {
          categoryIds.push(null);
          continue;
        }
        const categoryId = crypto.randomUUID();
        categoryIds.push(categoryId);
        await client.query(
          'INSERT INTO channel_categories (id, guild_id, name, position, created_at) VALUES ($1, $2, $3, $4, $5)',
          [categoryId, guildId, name, Number(category?.position) || 0, now()],
        );
      }
      let welcomeId = null;
      let firstTextId = null;
      for (const channel of structure.channels) {
        const type = channel?.type === 'voice' ? 'voice' : 'text';
        const checkedName =
          type === 'voice'
            ? cleanVoiceName(String(channel?.name ?? ''))
            : cleanChannelName(String(channel?.name ?? ''));
        if (!checkedName.ok) continue;
        const name = checkedName.value;
        const channelId = crypto.randomUUID();
        const index = channel?.categoryIndex;
        const categoryId =
          Number.isInteger(index) && index >= 0 ? categoryIds[index] ?? null : null;
        await client.query(
          'INSERT INTO channels (id, guild_id, name, type, topic, position, slowmode_seconds, category_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [
            channelId,
            guildId,
            name,
            type,
            clean(String(channel?.topic ?? ''), 200),
            Number(channel?.position) || 0,
            Math.max(0, Math.min(3600, Number(channel?.slowmode) || 0)),
            categoryId,
            now(),
          ],
        );
        if (type === 'text') {
          if (name.toLowerCase() === 'welcome') welcomeId = channelId;
          if (!firstTextId) firstTextId = channelId;
        }
      }
      if (!firstTextId) {
        firstTextId = crypto.randomUUID();
        await client.query(
          "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 0, $3)",
          [firstTextId, guildId, now()],
        );
      }
      await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [
        welcomeId ?? firstTextId,
        guildId,
      ]);
      for (const role of Array.isArray(structure.roles) ? structure.roles : []) {
        const checkedRole = cleanRoleName(String(role?.name ?? ''));
        if (!checkedRole.ok) continue;
        const name = checkedRole.value;
        await client.query(
          'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [
            crypto.randomUUID(),
            guildId,
            name,
            /^#[0-9a-fA-F]{6}$/.test(String(role?.color ?? '')) ? String(role.color) : '#9aa4b2',
            bitsFromNames(
              namesFromBits(Number(role?.permissions) || 0).filter((name) =>
                CUSTOM_PERMISSIONS.includes(name),
              ),
            ),
            Number(role?.position) || 0,
            role?.hoist === true,
            now(),
          ],
        );
      }
      });
    } catch (error) {
      await run('DELETE FROM guilds WHERE id = $1', [guildId]).catch(() => undefined);
      console.error('[template] could not apply layout', error?.message ?? error);
      return fail(res, 500, 'Could not make the server from that template.');
    }
    invalidateGuildCache(req.user.id);
    const guild = await guildPayload(guildId, req.user.id);
    res.status(201).json({ guild });
  });

  /* ------------------------------------------------------- server settings */

  // Everything the settings screen needs in one answer: the guild and its codes.
  router.get('/guilds/:guildId/settings', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);

    const guild = await guildPayload(guildId, req.user.id);
    if (!guild) return fail(res, 404, 'Server not found.');

    const rows = await all(
      'SELECT code, created_at, max_uses, expires_at FROM invites WHERE guild_id = $1 ORDER BY created_at',
      [guildId],
    );
    const invites = [];
    for (const row of rows) {
      const used = await one('SELECT COUNT(*)::int AS n FROM invite_uses WHERE code = $1', [row.code]);
      invites.push({
        code: row.code,
        uses: used?.n ?? 0,
        createdAt: row.created_at,
        maxUses: row.max_uses ?? null,
        expiresAt: row.expires_at ?? null,
      });
    }
    res.json({ guild, invites });
  });

  router.delete('/guilds/:guildId/invites/:code', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(guildId, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    const removed = await run('DELETE FROM invites WHERE guild_id = $1 AND code = $2', [
      guildId,
      String(req.params.code ?? '').toLowerCase(),
    ]);
    if (!removed) return fail(res, 404, 'That invite is not valid.');
    res.json({ ok: true });
  });

  /* ------------------------------------------------------------- categories */

  router.post('/guilds/:guildId/categories', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(guildId, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    const name = clean(req.body?.name, 40);
    if (name.length < 1) return fail(res, 400, 'Give the category a name.');

    const next = await one(
      'SELECT COALESCE(MAX(position), 0) + 1 AS p FROM channel_categories WHERE guild_id = $1',
      [guildId],
    );
    const category = {
      id: crypto.randomUUID(),
      name,
      position: Number(next?.p ?? 1),
    };
    await run(
      'INSERT INTO channel_categories (id, guild_id, name, position, created_at) VALUES ($1, $2, $3, $4, $5)',
      [category.id, guildId, category.name, category.position, now()],
    );
    await broadcastGuild(guildId, { type: 'guild:layout', guildId });
    res.status(201).json({ category });
  });

  router.patch('/categories/:categoryId', requireAuth, async (req, res) => {
    const category = await one('SELECT * FROM channel_categories WHERE id = $1', [
      req.params.categoryId,
    ]);
    if (!category) return fail(res, 404, 'Category not found.');
    const access = await guildAccess(category.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(category.guild_id, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    if (typeof req.body?.name === 'string') {
      const name = clean(req.body.name, 40);
      if (name.length < 1) return fail(res, 400, 'Give the category a name.');
      await run('UPDATE channel_categories SET name = $1 WHERE id = $2', [name, category.id]);
    }
    const position = Number(req.body?.position);
    if (Number.isFinite(position) && position >= 0) {
      await run('UPDATE channel_categories SET position = $1 WHERE id = $2', [
        Math.floor(position),
        category.id,
      ]);
    }

    const updated = await one('SELECT * FROM channel_categories WHERE id = $1', [category.id]);
    const payload = { id: updated.id, name: updated.name, position: updated.position };
    await broadcastGuild(category.guild_id, { type: 'guild:layout', guildId: category.guild_id });
    res.json({ category: payload });
  });

  router.delete('/categories/:categoryId', requireAuth, async (req, res) => {
    const category = await one('SELECT * FROM channel_categories WHERE id = $1', [
      req.params.categoryId,
    ]);
    if (!category) return fail(res, 404, 'Category not found.');
    const access = await guildAccess(category.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(category.guild_id, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    // The channels stay; they only lose their heading.
    await run('UPDATE channels SET category_id = NULL WHERE category_id = $1', [category.id]);
    await run('DELETE FROM channel_categories WHERE id = $1', [category.id]);
    await broadcastGuild(category.guild_id, { type: 'guild:layout', guildId: category.guild_id });
    res.json({ ok: true });
  });

  /* --------------------------------------------------------------- channels */

  router.post('/guilds/:guildId/channels', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(guildId, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    const type = req.body?.type === 'voice' ? 'voice' : 'text';
    const checkedName = type === 'voice' ? cleanVoiceName(req.body?.name) : cleanChannelName(req.body?.name);
    if (!checkedName.ok) return fail(res, 400, checkedName.error);
    const name = checkedName.value;

    const position = (
      await one(
        'SELECT COALESCE(MAX(position), 0) + 1 AS p FROM channels WHERE guild_id = $1',
        [guildId],
      )
    ).p;
    // A new channel may land straight inside a category.
    let categoryId = null;
    if (typeof req.body?.categoryId === 'string' && UUID.test(req.body.categoryId)) {
      const category = await one(
        'SELECT id FROM channel_categories WHERE id = $1 AND guild_id = $2',
        [req.body.categoryId, guildId],
      );
      if (!category) return fail(res, 400, 'That category is not here.');
      categoryId = category.id;
    }

    const channel = { id: crypto.randomUUID(), name, type, topic: '', categoryId };
    await run(
      'INSERT INTO channels (id, guild_id, name, type, topic, position, category_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [channel.id, guildId, name, type, '', position, categoryId, now()],
    );

    await auditLog(guildId, req.user.id, 'channel_create', channel.id, name);
    await broadcastGuild(guildId, { type: 'channel:create', guildId, channel });
    res.status(201).json({ channel });
  });

  router.patch('/channels/:channelId', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(channel.guild_id, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    const topic = clean(req.body?.topic, 200);
    if (String(req.body?.name ?? '').trim() !== '') {
      const checkedName =
        channel.type === 'voice' ? cleanVoiceName(req.body.name) : cleanChannelName(req.body.name);
      if (!checkedName.ok) return fail(res, 400, checkedName.error);
      await run('UPDATE channels SET name = $1 WHERE id = $2', [checkedName.value, channel.id]);
    }
    if (typeof req.body?.topic === 'string') {
      await run('UPDATE channels SET topic = $1 WHERE id = $2', [topic, channel.id]);
    }
    // `categoryId: null` takes the channel out of its category.
    if (typeof req.body?.categoryId !== 'undefined') {
      const wanted = req.body.categoryId;
      if (wanted === null || wanted === '') {
        await run('UPDATE channels SET category_id = NULL WHERE id = $1', [channel.id]);
      } else if (typeof wanted === 'string' && UUID.test(wanted)) {
        const category = await one(
          'SELECT id FROM channel_categories WHERE id = $1 AND guild_id = $2',
          [wanted, channel.guild_id],
        );
        if (!category) return fail(res, 400, 'That category is not here.');
        await run('UPDATE channels SET category_id = $1 WHERE id = $2', [category.id, channel.id]);
      } else {
        return fail(res, 400, 'That category is not valid.');
      }
    }

    const updated = await one('SELECT * FROM channels WHERE id = $1', [channel.id]);
    const payload = {
      id: updated.id,
      name: updated.name,
      type: updated.type,
      topic: updated.topic ?? '',
      categoryId: updated.category_id ?? null,
    };
    await broadcastGuild(channel.guild_id, {
      type: 'channel:update',
      guildId: channel.guild_id,
      channelId: channel.id,
    });
    res.json({ channel: payload });
  });

  // What one channel lets each role do. Any member who can see the channel may
  // read the list; only an admin may change it.
  const CHANNEL_PERMISSIONS = ['viewChannel', 'sendMessages', 'addReactions'];

  function channelMasks(allow, deny) {
    return { allow: bitsFromNames(allow), deny: bitsFromNames(deny) };
  }

  router.get('/channels/:channelId/permissions', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'viewChannel');
    if (!access.ok) return fail(res, access.status, access.error);

    const rows = await all(
      'SELECT role_id, allow, deny FROM channel_overrides WHERE channel_id = $1 ORDER BY role_id',
      [channel.id],
    );
    const overrides = rows.map((row) => ({
      roleId: row.role_id,
      allow: namesFromBits(row.allow),
      deny: namesFromBits(row.deny),
    }));
    res.json({
      overrides,
      me: { bits: access.bits, permissions: namesFromBits(access.bits) },
    });
  });

  router.put('/channels/:channelId/permissions', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const needsTwoFactor = await adminNeedsTwoFactor(channel.guild_id, access, req.user);
    if (needsTwoFactor) return fail(res, 403, needsTwoFactor);

    const roleId = String(req.body?.roleId ?? '').trim();
    if (roleId !== ROLE_MEMBER && roleId !== ROLE_ADMIN) {
      const role = await one('SELECT id FROM guild_roles WHERE id = $1 AND guild_id = $2', [
        roleId,
        channel.guild_id,
      ]);
      if (!role) return fail(res, 400, 'That role is not in this server.');
    }

    const allowNames = Array.isArray(req.body?.allow)
      ? req.body.allow.filter((name) => CHANNEL_PERMISSIONS.includes(name))
      : [];
    const denyNames = Array.isArray(req.body?.deny)
      ? req.body.deny.filter((name) => CHANNEL_PERMISSIONS.includes(name))
      : [];
    const { allow, deny } = channelMasks(allowNames, denyNames);

    if (!allow && !deny) {
      await run('DELETE FROM channel_overrides WHERE channel_id = $1 AND role_id = $2', [
        channel.id,
        roleId,
      ]);
    } else {
      await run(
        `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = $3, deny = $4`,
        [channel.id, roleId, allow, deny],
      );
    }

    await broadcastGuild(channel.guild_id, {
      type: 'channel:permissions',
      guildId: channel.guild_id,
      channelId: channel.id,
    });
    res.json({ override: { roleId, allow: allowNames, deny: denyNames } });
  });

  router.delete('/channels/:channelId', requireAuth, async (req, res) => {
    const channel = await channelFor(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageChannels');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(channel.guild_id, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    if (channel.type === 'text') {
      const texts = await one(
        "SELECT COUNT(*) AS n FROM channels WHERE guild_id = $1 AND type = 'text'",
        [channel.guild_id],
      );
      if (texts.n <= 1) return fail(res, 400, 'Keep at least one text channel.');
    }

    await run('DELETE FROM channels WHERE id = $1', [channel.id]);
    await auditLog(channel.guild_id, req.user.id, 'channel_delete', channel.id, channel.name);
    await broadcastGuild(channel.guild_id, {
      type: 'channel:delete',
      guildId: channel.guild_id,
      channelId: channel.id,
    });
    res.json({ ok: true });
  });
}
