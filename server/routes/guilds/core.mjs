import { all, one, pickColor, run } from '../../db.mjs';
import { broadcastGuild, sendToUser, sendToUsers } from '../../hub.mjs';
import {
  guildVoiceEntries,
  invalidateGuildCache,
  leaveGuildRooms,
  leaveGuildRoomsAll,
} from '../../rooms.mjs';
import { planMaxGuilds } from '../../billing.mjs';
import { noteVoiceEvictions, postEveryPeer } from '../../bus.mjs';
import { freshVoiceAudiences } from '../../realtime/voicePermissions.mjs';
import { announce } from '../../realtime/roomAccess.mjs';
import { cleanGuildName } from '../../names.mjs';
import { ROLE_OWNER, guildAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

export function addGuildCoreRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    clean,
    membership,
    guildPayload,
    createGuildFor,
    UUID,
  } = deps;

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

    if (req.body && 'bannerMediaId' in req.body) {
      const value = req.body.bannerMediaId;
      if (value === null || value === '') {
        await run('UPDATE guilds SET banner_media_id = NULL WHERE id = $1', [guildId]);
      } else if (typeof value === 'string' && UUID.test(value)) {
        const picture = await one('SELECT kind FROM media WHERE id = $1 AND owner_id = $2', [
          value,
          req.user.id,
        ]);
        if (!picture || picture.kind !== 'server-banner') {
          return fail(res, 400, 'That image is not a server banner.');
        }
        await run('UPDATE guilds SET banner_media_id = $1 WHERE id = $2', [value, guildId]);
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

    const captured = await guildVoiceEntries(guildId);
    const audiences = await freshVoiceAudiences(
      guildId,
      captured.entries.map((entry) => entry.channelId),
    );
    const left = await leaveGuildRoomsAll(guildId);
    noteVoiceEvictions(left.length);
    for (const entry of captured.entries) {
      sendToUsers([...new Set([...(audiences.get(entry.channelId) ?? []), entry.userId])], {
        type: 'voice:leave',
        channelId: entry.channelId,
        userId: entry.userId,
      });
    }
    await broadcastGuild(guildId, { type: 'guild:delete', guildId });
    await run('DELETE FROM guilds WHERE id = $1', [guildId]);
    invalidateGuildCache();
    void postEveryPeer('/internal/evict-voice', {
      guildId,
      channelIds: captured.channelIds,
    }).catch(() => undefined);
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
      const captured = await guildVoiceEntries(guildId);
      const audiences = await freshVoiceAudiences(
        guildId,
        captured.entries.map((entry) => entry.channelId),
      );
      const left = await leaveGuildRoomsAll(guildId);
      noteVoiceEvictions(left.length);
      for (const entry of captured.entries) {
        sendToUsers([...new Set([...(audiences.get(entry.channelId) ?? []), entry.userId])], {
          type: 'voice:leave',
          channelId: entry.channelId,
          userId: entry.userId,
        });
      }
      await broadcastGuild(guildId, { type: 'guild:delete', guildId });
      await run('DELETE FROM guilds WHERE id = $1', [guildId]);
      void postEveryPeer('/internal/evict-voice', {
        guildId,
        channelIds: captured.channelIds,
      }).catch(() => undefined);
    } else {
      const captured = await guildVoiceEntries(guildId, req.user.id);
      await run('DELETE FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        req.user.id,
      ]);
      await run('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        req.user.id,
      ]);
      invalidateGuildCache(req.user.id);
      const leftRooms = await leaveGuildRooms(req.user.id, guildId);
      noteVoiceEvictions(leftRooms.length);
      for (const entry of captured.entries) {
        const payload = { type: 'voice:leave', channelId: entry.channelId, userId: req.user.id };
        await announce(entry.channelId, payload, req.user.id);
        sendToUser(req.user.id, payload);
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
}
