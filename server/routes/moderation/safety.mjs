// Operator safety actions: account suspension, message takedown, server takedown
// and the private operator audit log.
import { all, one, tx } from '../../db.mjs';
import { broadcastChannel, closeSessionSockets, sendToUser, sendToUsers } from '../../hub.mjs';
import { noteVoiceEvictions, postEveryPeer } from '../../bus.mjs';
import {
  clearVoiceChannels,
  guildMemberIds,
  guildVoiceEntries,
  invalidateGuildCache,
  roomSnapshot,
} from '../../rooms.mjs';
import { freshVoiceAudiences } from '../../realtime/voicePermissions.mjs';
import { dmMemberIds, dmPayload } from '../../dm.mjs';
import { isBlockedEither } from '../../friends.mjs';
import { writeOperatorAudit } from '../../operatorAudit.mjs';
import { suspensionActive } from '../../suspension.mjs';
import { operatorName } from './shared.mjs';

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const HOUR_MS = 60 * 60 * 1000;

function cleanText(value, max = 500) {
  return String(value ?? '')
    .replace(CONTROL, '')
    .trim()
    .slice(0, max);
}

function requiredReason(value) {
  const text = cleanText(value, 500);
  return text.length >= 3 ? text : null;
}

function optionalReason(value) {
  return cleanText(value, 500) || null;
}

function denied(req, res, verb) {
  if (req.user.username === operatorName()) return false;
  res.status(403).json({ error: `Not yours to ${verb}.` });
  return true;
}

/** Registers the operator people, takedown and audit endpoints. */
export function registerSafetyRoutes(router, deps) {
  const { requireAuth, fail } = deps;

  /* ---------------------------------------------------------------- people */

  router.get('/admin/users', requireAuth, async (req, res) => {
    if (denied(req, res, 'read')) return;
    const query = cleanText(req.query.q, 80);
    const pattern = `%${query}%`;
    const at = Date.now();
    const rows = await all(
      `SELECT u.id, u.username, u.display_name, u.plan, u.created_at,
              u.suspended_at, u.suspended_until, u.suspension_reason,
              (SELECT count(*)::int FROM guild_members gm WHERE gm.user_id = u.id) AS guilds,
              (SELECT count(*)::int FROM guilds g WHERE g.owner_id = u.id) AS owned,
              (SELECT count(*)::int FROM messages m WHERE m.author_id = u.id) +
              (SELECT count(*)::int FROM dm_messages m WHERE m.author_id = u.id) AS messages
         FROM users u
        WHERE u.is_bot = FALSE
          AND ($1 = '' OR u.username ILIKE $2 OR u.display_name ILIKE $2)
        ORDER BY u.created_at DESC
        LIMIT 50`,
      [query, pattern],
    );
    res.json({
      users: rows.map((row) => {
        const active = suspensionActive(row, at);
        return {
          id: row.id,
          username: row.username,
          displayName: row.display_name,
          plan: row.plan ?? 'free',
          createdAt: Number(row.created_at),
          guilds: Number(row.guilds),
          owned: Number(row.owned),
          messages: Number(row.messages),
          suspended: active,
          suspensionExpired: Boolean(row.suspended_at && !active),
          suspendedAt: row.suspended_at ? Number(row.suspended_at) : null,
          suspendedUntil: row.suspended_until ? Number(row.suspended_until) : null,
          suspensionReason: row.suspension_reason ?? null,
        };
      }),
    });
  });

  // Express 4 does not catch a rejected async handler. A failed safety write
  // must return a server error after rollback, not leave the request hanging.
  const safetyWrite = (handler) => (req, res, next) => {
    Promise.resolve(handler(req, res)).catch(() =>
      next(Object.assign(new Error('Operator safety action failed'), { status: 500 })),
    );
  };

  // Row locking orders writes, but two machines can have different clocks or
  // commit in the same millisecond. Give this account's audit rows a matching
  // order, so the operator can see the actual sequence of changes.
  async function safetyAuditTime(client, userId, at) {
    const previous = await client.query(
      `SELECT MAX(created_at) AS last FROM operator_audit
        WHERE target_type = 'user' AND target_id = $1
          AND action IN ('suspend_user', 'unsuspend_user')`,
      [userId],
    );
    return Math.max(at, Number(previous.rows[0]?.last ?? 0) + 1);
  }

  router.post('/admin/users/:userId/suspend', requireAuth, safetyWrite(async (req, res) => {
    if (denied(req, res, 'change')) return;
    const result = await tx(async (client) => {
      // This row lock is shared by every app machine. Read the previous state
      // only after taking it, so concurrent changes produce truthful audit rows.
      const found = await client.query(
        `SELECT id, username, is_bot, suspended_at, suspended_until
           FROM users WHERE id = $1 FOR UPDATE`,
        [req.params.userId],
      );
      const target = found.rows[0];
      if (!target) return { error: [404, 'Person not found.'] };
      if (String(target.username).toLowerCase() === operatorName()) {
        return { error: [400, 'The operator account cannot be suspended.'] };
      }
      if (target.is_bot) return { error: [400, 'Bot accounts cannot be suspended here.'] };
      const reason = requiredReason(req.body?.reason);
      if (!reason) return { error: [400, 'Write a reason with 3 characters or more.'] };
      let hours = null;
      if (req.body?.durationHours !== null) {
        hours = Number(req.body?.durationHours);
        if (!Number.isInteger(hours) || hours < 1 || hours > 8760) {
          return { error: [400, 'Pick 1 to 8760 hours, or a permanent suspension.'] };
        }
      }
      const at = Date.now();
      const auditAt = await safetyAuditTime(client, target.id, at);
      const until = hours === null ? null : at + hours * HOUR_MS;
      const previous = suspensionActive(target, at)
        ? 'Replaced an active suspension'
        : target.suspended_at
          ? 'Replaced an expired suspension'
          : 'Account was not suspended';
      await client.query(
        `UPDATE users
            SET suspended_at = $1, suspended_until = $2, suspension_reason = $3, suspended_by = $4
          WHERE id = $5`,
        [at, until, reason, req.user.id, target.id],
      );
      const removedSessions = await client.query(
        'DELETE FROM sessions WHERE user_id = $1 RETURNING token',
        [target.id],
      );
      await client.query('DELETE FROM login_challenges WHERE user_id = $1', [target.id]);
      await client.query('DELETE FROM password_resets WHERE user_id = $1', [target.id]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'suspend_user',
          targetType: 'user',
          targetId: target.id,
          targetName: `@${target.username}`,
          reason,
          detail: `${hours === null ? 'Permanent suspension' : `Suspended for ${hours} hour(s)`}; ${previous}`,
          at: auditAt,
        },
        client,
      );
      return { targetId: target.id, until, reason, tokens: removedSessions.rows.map((row) => row.token) };
    });
    if (result.error) return fail(res, ...result.error);

    // Close only the sessions deleted by this action. An unsuspend and a new
    // login on another machine may have completed before these posts arrive.
    invalidateGuildCache(result.targetId);
    for (const token of result.tokens) closeSessionSockets(token, 'account suspended');
    // A long device list must not start thousands of peer requests at once.
    let nextToken = 0;
    const revokeSessions = async () => {
      while (nextToken < result.tokens.length) {
        const token = result.tokens[nextToken++];
        await postEveryPeer('/internal/revoke-session', { token }).catch(() => undefined);
      }
    };
    for (let i = 0; i < Math.min(4, result.tokens.length); i += 1) void revokeSessions();
    res.json({ ok: true, suspended: true, suspendedUntil: result.until, suspensionReason: result.reason });
  }));

  router.post('/admin/users/:userId/unsuspend', requireAuth, safetyWrite(async (req, res) => {
    if (denied(req, res, 'change')) return;
    const result = await tx(async (client) => {
      const found = await client.query(
        `SELECT id, username, suspended_at, suspended_until
           FROM users WHERE id = $1 FOR UPDATE`,
        [req.params.userId],
      );
      const target = found.rows[0];
      if (!target) return { error: [404, 'Person not found.'] };
      if (String(target.username).toLowerCase() === operatorName()) {
        return { error: [400, 'The operator account cannot be changed here.'] };
      }
      const at = Date.now();
      const auditAt = await safetyAuditTime(client, target.id, at);
      const detail = suspensionActive(target, at)
        ? 'Suspension cleared'
        : target.suspended_at
          ? 'Expired suspension cleared'
          : 'Account was not suspended';
      await client.query(
        `UPDATE users
            SET suspended_at = NULL, suspended_until = NULL,
                suspension_reason = NULL, suspended_by = NULL
          WHERE id = $1`,
        [target.id],
      );
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'unsuspend_user',
          targetType: 'user',
          targetId: target.id,
          targetName: `@${target.username}`,
          detail,
          at: auditAt,
        },
        client,
      );
      return {};
    });
    if (result.error) return fail(res, ...result.error);
    res.json({ ok: true, suspended: false });
  }));

  /* --------------------------------------------------------------- takedown */

  router.post('/admin/messages/:messageId/delete', requireAuth, async (req, res) => {
    if (denied(req, res, 'change')) return;
    const row = await one(
      `SELECT m.id, m.channel_id, m.author_id, m.content,
              c.guild_id, c.name AS channel_name, g.name AS guild_name,
              u.username AS author_username
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         JOIN guilds g ON g.id = c.guild_id
         JOIN users u ON u.id = m.author_id
        WHERE m.id = $1`,
      [req.params.messageId],
    );
    if (!row) return fail(res, 404, 'Message not found.');
    let newestAt = 0;
    await tx(async (client) => {
      await client.query('DELETE FROM messages WHERE id = $1', [row.id]);
      const newest = await client.query(
        'SELECT COALESCE(max(created_at), 0) AS at FROM messages WHERE channel_id = $1',
        [row.channel_id],
      );
      newestAt = Number(newest.rows[0]?.at ?? 0);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'delete_message',
          targetType: 'message',
          targetId: row.id,
          targetName: String(row.content || '').trim().slice(0, 120) || 'Media message',
          reason: optionalReason(req.body?.reason),
          detail: `In #${row.channel_name} of ${row.guild_name}, by @${row.author_username}`,
        },
        client,
      );
    });
    await broadcastChannel(row.channel_id, row.guild_id, {
      type: 'message:delete',
      messageId: row.id,
      channelId: row.channel_id,
      latestAt: newestAt,
    });
    res.json({ ok: true, messageId: row.id });
  });

  router.post('/admin/dm-messages/:messageId/delete', requireAuth, async (req, res) => {
    if (denied(req, res, 'change')) return;
    const row = await one(
      `SELECT m.*, u.username AS author_username
         FROM dm_messages m JOIN users u ON u.id = m.author_id
        WHERE m.id = $1`,
      [req.params.messageId],
    );
    if (!row) return fail(res, 404, 'Message not found.');
    const dm = await one('SELECT * FROM dms WHERE id = $1', [row.dm_id]);
    if (!dm) return fail(res, 404, 'Message not found.');
    await tx(async (client) => {
      await client.query('DELETE FROM dm_messages WHERE id = $1', [row.id]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'delete_dm_message',
          targetType: 'message',
          targetId: row.id,
          targetName: String(row.content || '').trim().slice(0, 120) || 'Media message',
          reason: optionalReason(req.body?.reason),
          detail: `In ${dm.is_group ? `group ${dm.name ?? ''}`.trim() : 'a direct conversation'}, by @${row.author_username}`,
        },
        client,
      );
    });
    const memberIds = dm.is_group ? await dmMemberIds(dm.id) : [dm.user_a, dm.user_b].filter(Boolean);
    const blocked = dm.is_group ? false : await isBlockedEither(dm.user_a, dm.user_b);
    for (const memberId of memberIds) {
      if (blocked && memberId !== row.author_id) continue;
      const view = await dmPayload(dm, memberId);
      sendToUser(memberId, {
        type: 'dm:delete',
        dmId: dm.id,
        messageId: row.id,
        authorId: row.author_id,
        unread: view.unread,
      });
    }
    res.json({ ok: true, messageId: row.id });
  });

  router.get('/admin/servers', requireAuth, async (req, res) => {
    if (denied(req, res, 'read')) return;
    const query = cleanText(req.query.q, 80);
    const pattern = `%${query}%`;
    const rows = await all(
      `SELECT g.id, g.name, g.created_at, g.listed, g.directory_blocked,
              owner.id AS owner_id, owner.username AS owner_username,
              owner.display_name AS owner_name,
              (SELECT count(*)::int FROM guild_members gm WHERE gm.guild_id = g.id) AS member_count
         FROM guilds g JOIN users owner ON owner.id = g.owner_id
        WHERE ($1 = '' OR g.name ILIKE $2 OR owner.username ILIKE $2 OR owner.display_name ILIKE $2)
        ORDER BY g.created_at DESC
        LIMIT 50`,
      [query, pattern],
    );
    res.json({
      servers: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: Number(row.created_at),
        memberCount: Number(row.member_count),
        listed: Boolean(row.listed),
        blocked: Boolean(row.directory_blocked),
        removable: String(row.owner_username).toLowerCase() !== operatorName(),
        owner: {
          id: row.owner_id,
          username: row.owner_username,
          displayName: row.owner_name,
        },
      })),
    });
  });

  router.post('/admin/servers/:guildId/delete', requireAuth, async (req, res) => {
    if (denied(req, res, 'change')) return;
    const guild = await one(
      `SELECT g.id, g.name, owner.username AS owner_username
         FROM guilds g JOIN users owner ON owner.id = g.owner_id
        WHERE g.id = $1`,
      [req.params.guildId],
    );
    if (!guild) return fail(res, 404, 'Server not found.');
    if (String(guild.owner_username).toLowerCase() === operatorName()) {
      return fail(res, 400, 'Servers owned by the operator cannot be removed here.');
    }
    const reason = requiredReason(req.body?.reason);
    if (!reason) return fail(res, 400, 'Write a reason with 3 characters or more.');
    const count = await one('SELECT count(*)::int AS n FROM guild_members WHERE guild_id = $1', [
      guild.id,
    ]);
    const members = Number(count?.n ?? 0);
    // Capture the audience and every voice room, including rooms on other
    // machines, before the delete removes the rows that the lookups read.
    // The cached member ids also survive until the cache is cleared below.
    const memberIds = await guildMemberIds(guild.id);
    const { channelIds, entries } = await guildVoiceEntries(guild.id);
    const audiences = await freshVoiceAudiences(
      guild.id,
      entries.map((entry) => entry.channelId),
    );
    await tx(async (client) => {
      await client.query('DELETE FROM guilds WHERE id = $1', [guild.id]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'delete_server',
          targetType: 'server',
          targetId: guild.id,
          targetName: guild.name,
          reason,
          detail: `Owner @${guild.owner_username}, ${members} member(s)`,
        },
        client,
      );
    });
    const localSeats = roomSnapshot().filter((entry) => channelIds.includes(entry.channelId)).length;
    clearVoiceChannels(channelIds);
    noteVoiceEvictions(localSeats);
    for (const entry of entries) {
      sendToUsers([...new Set([...(audiences.get(entry.channelId) ?? []), entry.userId])], {
        type: 'voice:leave',
        channelId: entry.channelId,
        userId: entry.userId,
      });
    }
    sendToUsers(memberIds, { type: 'guild:delete', guildId: guild.id });
    invalidateGuildCache();
    // Pass the channel ids too: the peer cannot look them up after the guild
    // row and its channels are gone.
    void postEveryPeer('/internal/evict-voice', { guildId: guild.id, channelIds }).catch(
      () => undefined,
    );
    res.json({ ok: true, guildId: guild.id });
  });

  /* ------------------------------------------------------------------ audit */

  router.get('/admin/audit', requireAuth, async (req, res) => {
    if (denied(req, res, 'read')) return;
    const rows = await all(
      `SELECT id, actor_name, action, target_type, target_id, target_name,
              reason, detail, created_at
         FROM operator_audit
        ORDER BY created_at DESC, id DESC
        LIMIT 100`,
    );
    res.json({
      entries: rows.map((row) => ({
        id: row.id,
        actorName: row.actor_name,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id ?? null,
        targetName: row.target_name ?? null,
        reason: row.reason ?? null,
        detail: row.detail ?? null,
        createdAt: Number(row.created_at),
      })),
    });
  });
}
