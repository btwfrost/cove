import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { noteVoiceEvictions, postEveryPeer } from '../../bus.mjs';
import { broadcastGuild, sendToUsers } from '../../hub.mjs';
import { guildVoiceEntries, leaveChannelRooms } from '../../rooms.mjs';
import { evictDeniedVoice, freshVoiceAudiences } from '../../realtime/voicePermissions.mjs';
import { cleanChannelName, cleanVoiceName } from '../../names.mjs';
import { cleanChannelTags, storedTags } from '../../forums.mjs';
import {
  CHANNEL_PERMISSION_KEYS,
  ROLE_ADMIN,
  ROLE_MEMBER,
  bitsFromNames,
  channelAccess,
  guildAccess,
  namesFromBits,
} from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

/** Voice rooms and stages share room handling, permissions and eviction. */
const isVoiceLike = (type) => type === 'voice' || type === 'stage';

export function addGuildChannelRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    now,
    clean,
    channelFor,
    auditLog,
    UUID,
  } = deps;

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

    const rawType = req.body?.type;
    const type =
      rawType === 'voice' || rawType === 'stage' || rawType === 'forum' ? rawType : 'text';
    const checkedName = isVoiceLike(type)
      ? cleanVoiceName(req.body?.name)
      : cleanChannelName(req.body?.name);
    if (!checkedName.ok) return fail(res, 400, checkedName.error);
    const name = checkedName.value;
    let forumTags = [];
    if (type === 'forum') {
      const checkedTags = cleanChannelTags(req.body?.forumTags ?? []);
      if (!checkedTags.ok) return fail(res, 400, checkedTags.error);
      forumTags = checkedTags.value;
    }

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

    const channel = {
      id: crypto.randomUUID(),
      name,
      type,
      topic: '',
      position: Number(position),
      categoryId,
      forumTags,
    };
    await run(
      'INSERT INTO channels (id, guild_id, name, type, topic, position, category_id, forum_tags, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [channel.id, guildId, name, type, '', position, categoryId, forumTags, now()],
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
      const checkedName = isVoiceLike(channel.type)
        ? cleanVoiceName(req.body.name)
        : cleanChannelName(req.body.name);
      if (!checkedName.ok) return fail(res, 400, checkedName.error);
      await run('UPDATE channels SET name = $1 WHERE id = $2', [checkedName.value, channel.id]);
    }
    if (typeof req.body?.topic === 'string') {
      await run('UPDATE channels SET topic = $1 WHERE id = $2', [topic, channel.id]);
    }
    if (typeof req.body?.forumTags !== 'undefined') {
      if (channel.type !== 'forum') {
        return fail(res, 400, 'Only forums have post tags.');
      }
      const checkedTags = cleanChannelTags(req.body.forumTags);
      if (!checkedTags.ok) return fail(res, 400, checkedTags.error);
      await run('UPDATE channels SET forum_tags = $1 WHERE id = $2', [
        checkedTags.value,
        channel.id,
      ]);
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
    // Dragging a channel in the list sets its sort number inside the group.
    if (typeof req.body?.position !== 'undefined') {
      const position = req.body.position;
      if (
        typeof position !== 'number' ||
        !Number.isInteger(position) ||
        position < 0 ||
        position > 2147483647
      ) {
        return fail(res, 400, 'That position is not valid.');
      }
      await run('UPDATE channels SET position = $1 WHERE id = $2', [position, channel.id]);
    }

    const updated = await one('SELECT * FROM channels WHERE id = $1', [channel.id]);
    const payload = {
      id: updated.id,
      name: updated.name,
      type: updated.type,
      topic: updated.topic ?? '',
      position: updated.position ?? 0,
      categoryId: updated.category_id ?? null,
      forumTags: storedTags(updated.forum_tags),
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
  const CHANNEL_PERMISSIONS = CHANNEL_PERMISSION_KEYS;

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
    if (roleId === ROLE_ADMIN) {
      return fail(res, 400, 'Admins always keep access to every channel.');
    }
    if (roleId !== ROLE_MEMBER) {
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

    // The channel row lock matches voice admission, so an override change and
    // a join cannot both read the old access and then miss each other's seats.
    await tx(async (client) => {
      await client.query('SELECT id FROM channels WHERE id = $1 FOR UPDATE', [channel.id]);
      if (!allow && !deny) {
        await client.query('DELETE FROM channel_overrides WHERE channel_id = $1 AND role_id = $2', [
          channel.id,
          roleId,
        ]);
      } else {
        await client.query(
          `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = $3, deny = $4`,
          [channel.id, roleId, allow, deny],
        );
      }
    });

    if (isVoiceLike(channel.type)) {
      await evictDeniedVoice(channel.guild_id, { channelId: channel.id });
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

    const roomEntries = isVoiceLike(channel.type)
      ? (await guildVoiceEntries(channel.guild_id)).entries.filter(
          (entry) => entry.channelId === channel.id,
        )
      : [];
    // Capture the voice audience before the channel is gone. A hidden room's
    // seats must not be sent to guild members who cannot view that room.
    const audience = isVoiceLike(channel.type)
      ? (await freshVoiceAudiences(channel.guild_id, [channel.id])).get(channel.id) ?? []
      : [];
    // Events that pointed at this channel keep their place as a plain note.
    const movedEvents = await run(
      `UPDATE guild_events
          SET channel_id = NULL,
              location = CASE WHEN location = '' THEN $2 ELSE location END,
              updated_at = $3
        WHERE channel_id = $1`,
      [channel.id, 'Removed channel', now()],
    );
    await run('DELETE FROM channels WHERE id = $1', [channel.id]);
    // A deleted voice channel must not leave seats behind, even for a client
    // that ignores channel:delete. Tell the allowed audience, then clear peers.
    noteVoiceEvictions(leaveChannelRooms(channel.id).length);
    for (const entry of roomEntries) {
      sendToUsers([...new Set([...audience, entry.userId])], {
        type: 'voice:leave',
        channelId: entry.channelId,
        userId: entry.userId,
      });
    }
    await auditLog(channel.guild_id, req.user.id, 'channel_delete', channel.id, channel.name);
    await broadcastGuild(channel.guild_id, {
      type: 'channel:delete',
      guildId: channel.guild_id,
      channelId: channel.id,
    });
    if (movedEvents > 0) {
      await broadcastGuild(channel.guild_id, {
        type: 'guild:events',
        guildId: channel.guild_id,
      });
    }
    if (isVoiceLike(channel.type)) {
      void postEveryPeer('/internal/evict-voice', {
        guildId: channel.guild_id,
        channelId: channel.id,
      }).catch(() => undefined);
    }
    res.json({ ok: true });
  });
}
