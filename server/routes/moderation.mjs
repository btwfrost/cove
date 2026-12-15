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
import { broadcastGuild, hasSockets, sendToPeers, sendToUser } from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { cachedIceServers } from '../rtc.mjs';
import { forgetDirectory } from '../directory.mjs';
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
  guildAccess,
  namesFromBits,
  permissionsFor,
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
export function addModerationRoutes(router, deps) {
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

  function reportClip(value, limit = 500) {
    return String(value ?? '').replace(/\r\n/g, '\n').slice(0, limit);
  }

  function parseContext(raw) {
    if (!raw) return null;
    try {
      return JSON.parse(String(raw));
    } catch {
      return null;
    }
  }

  /** A bounded copy of what was reported and the lines around it. */
  async function buildReportContext({ messageId, dmMessageId, groupDmId }) {
    if (messageId) {
      const msg = await one(
        `SELECT m.id, m.content, m.created_at, m.channel_id, u.username, u.display_name,
                c.name AS channel_name, g.name AS guild_name
           FROM messages m JOIN users u ON u.id = m.author_id
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
          WHERE m.id = $1`,
        [messageId],
      );
      if (msg) {
        const before = await all(
          `SELECT m.id, m.content, m.created_at, u.display_name FROM messages m
             JOIN users u ON u.id = m.author_id
            WHERE m.channel_id = $1 AND m.id <> $2 AND m.created_at <= $3
            ORDER BY m.created_at DESC LIMIT 5`,
          [msg.channel_id, msg.id, msg.created_at],
        );
        const after = await all(
          `SELECT m.id, m.content, m.created_at, u.display_name FROM messages m
             JOIN users u ON u.id = m.author_id
            WHERE m.channel_id = $1 AND m.id <> $2 AND m.created_at > $3
            ORDER BY m.created_at ASC LIMIT 5`,
          [msg.channel_id, msg.id, msg.created_at],
        );
        return {
          kind: 'channel',
          guildName: msg.guild_name ?? null,
          channelName: msg.channel_name ?? null,
          message: {
            author: msg.display_name || msg.username,
            content: reportClip(msg.content),
            createdAt: msg.created_at,
          },
          nearby: [...before.reverse(), ...after].map((row) => ({
            id: row.id,
            author: row.display_name,
            content: reportClip(row.content, 240),
            createdAt: row.created_at,
          })),
        };
      }
    }
    if (dmMessageId) {
      const msg = await one(
        `SELECT m.id, m.content, m.created_at, m.dm_id, u.username, u.display_name,
                d.is_group, d.name AS dm_name
           FROM dm_messages m JOIN users u ON u.id = m.author_id
           JOIN dms d ON d.id = m.dm_id
          WHERE m.id = $1`,
        [dmMessageId],
      );
      if (msg) {
        const before = await all(
          `SELECT m.id, m.content, m.created_at, u.display_name FROM dm_messages m
             JOIN users u ON u.id = m.author_id
            WHERE m.dm_id = $1 AND m.id <> $2 AND m.created_at <= $3
            ORDER BY m.created_at DESC LIMIT 5`,
          [msg.dm_id, msg.id, msg.created_at],
        );
        const after = await all(
          `SELECT m.id, m.content, m.created_at, u.display_name FROM dm_messages m
             JOIN users u ON u.id = m.author_id
            WHERE m.dm_id = $1 AND m.id <> $2 AND m.created_at > $3
            ORDER BY m.created_at ASC LIMIT 5`,
          [msg.dm_id, msg.id, msg.created_at],
        );
        return {
          kind: msg.is_group ? 'group' : 'direct',
          dmName: msg.dm_name ?? null,
          message: {
            author: msg.display_name || msg.username,
            content: reportClip(msg.content),
            createdAt: msg.created_at,
          },
          nearby: [...before.reverse(), ...after].map((row) => ({
            id: row.id,
            author: row.display_name,
            content: reportClip(row.content, 240),
            createdAt: row.created_at,
          })),
        };
      }
    }
    if (groupDmId) {
      const group = await one('SELECT name FROM dms WHERE id = $1', [groupDmId]);
      const members = await all(
        `SELECT u.username, u.display_name FROM dm_members m
           JOIN users u ON u.id = m.user_id
          WHERE m.dm_id = $1 ORDER BY m.joined_at, u.display_name LIMIT 12`,
        [groupDmId],
      );
      return {
        kind: 'group',
        dmName: group?.name ?? null,
        members: members.map((row) => row.display_name || row.username),
      };
    }
    return null;
  }

  /* ------------------------------------------------------------- contact */

  // A private note to the operator. Nothing here is ever public.
  router.post('/contact', requireAuth, async (req, res) => {
    const ip = req.clientIp ?? 'unknown';
    if (!rateLimit(`contact:${req.user.id}`, 3, 24 * 60 * 60_000)) {
      return fail(res, 429, 'You have sent enough messages today. Try again tomorrow.');
    }
    if (!rateLimit(`contact-ip:${ip}`, 10, 24 * 60 * 60_000)) {
      return fail(res, 429, 'Too many messages from here today.');
    }

    const topic = String(req.body?.topic ?? '');
    if (!CONTACT_TOPICS.has(topic)) return fail(res, 400, 'Pick a topic.');
    const message = contactText(req.body?.message);
    if (message.length < 10) return fail(res, 400, 'Write a little more (10 characters or more).');

    await run(
      'INSERT INTO contact_messages (id, user_id, topic, message, created_at) VALUES ($1, $2, $3, $4, $5)',
      [crypto.randomUUID(), req.user.id, topic, message, now()],
    );
    res.json({ ok: true });
  });

  // Only the operator reads the inbox. Everyone else gets 403.
  router.get('/contact', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to read.');

    const rows = await all(
      `SELECT c.*, u.username, u.display_name FROM contact_messages c
         JOIN users u ON u.id = c.user_id
        ORDER BY c.created_at DESC LIMIT 100`,
      [],
    );
    res.json({
      messages: rows.map((row) => ({
        id: row.id,
        topic: row.topic,
        message: row.message,
        createdAt: row.created_at,
        handled: Boolean(row.handled),
        user: { id: row.user_id, username: row.username, displayName: row.display_name },
      })),
    });
  });

  // The report inbox. Only the operator reads it.
  router.get('/reports', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to read.');

    const rows = await all(
      `SELECT r.*,
              reporter.username AS reporter_username,
              reporter.display_name AS reporter_name,
              target.username AS target_username,
              target.display_name AS target_name,
              g.name AS guild_name,
              COALESCE(grp.name, r.dm_name) AS resolved_dm_name
         FROM reports r
         JOIN users reporter ON reporter.id = r.reporter_id
         LEFT JOIN users target ON target.id = r.target_user_id
         LEFT JOIN guilds g ON g.id = r.guild_id
         LEFT JOIN dms grp ON grp.id = r.dm_id AND grp.is_group = TRUE
        ORDER BY r.created_at DESC LIMIT 100`,
      [],
    );

    res.json({
      reports: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        note: row.note ?? null,
        createdAt: row.created_at,
        handled: Boolean(row.handled),
        reporter: { id: row.reporter_id, username: row.reporter_username, displayName: row.reporter_name },
        target: row.target_user_id
          ? { id: row.target_user_id, username: row.target_username, displayName: row.target_name }
          : null,
        guildName: row.guild_name ?? null,
        dmName: row.dm_id ? (row.resolved_dm_name ?? 'Group message') : null,
        messageId: row.message_id ?? null,
        dmMessageId: row.dm_message_id ?? null,
        context: parseContext(row.context),
        operatorNote: row.operator_note ?? null,
      })),
    });
  });

  router.patch('/reports/:id', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to change.');
    const body = req.body ?? {};
    const hasHandled = Object.prototype.hasOwnProperty.call(body, 'handled');
    const hasNote = Object.prototype.hasOwnProperty.call(body, 'operatorNote');
    const existing = await one('SELECT handled, operator_note FROM reports WHERE id = $1', [
      req.params.id,
    ]);
    if (!existing) return fail(res, 404, 'Report not found.');
    const handled = hasHandled ? Boolean(body.handled) : Boolean(existing.handled);
    const rawNote = typeof body.operatorNote === 'string' ? body.operatorNote : '';
    const operatorNote = hasNote
      ? rawNote
          .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
          .trim()
          .slice(0, 1000) || null
      : existing.operator_note;
    await run('UPDATE reports SET handled = $1, operator_note = $2 WHERE id = $3', [
      handled,
      operatorNote,
      req.params.id,
    ]);
    res.json({ ok: true, handled, operatorNote });
  });

  router.patch('/contact/:id', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to change.');
    const handled = Boolean(req.body?.handled);
    await run('UPDATE contact_messages SET handled = $1 WHERE id = $2', [handled, req.params.id]);
    res.json({ ok: true, handled });
  });

  /* ---------------------------------------------------------------- reports */

  router.post('/reports', requireAuth, async (req, res) => {
    if (!rateLimit(`report:user:${req.user.id}`, 5, 60 * 60_000))
      return fail(res, 429, 'You have sent enough reports for now.');
    if (!rateLimit(`report:ip:${req.clientIp ?? 'unknown'}`, 20, 60 * 60_000))
      return fail(res, 429, 'You have sent enough reports for now.');

    const reason = String(req.body?.reason ?? '').trim().toLowerCase();
    if (!REPORT_REASONS.has(reason)) return fail(res, 400, 'Pick a reason from the list.');

    const rawNote = req.body?.note;
    const note =
      typeof rawNote === 'string'
        ? rawNote
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
            .trim()
            .slice(0, MAX_NOTE) || null
        : null;

    const userId = String(req.body?.userId ?? '').trim();
    const messageId = String(req.body?.messageId ?? '').trim();
    const dmMessageId = String(req.body?.dmMessageId ?? '').trim();
    const dmId = String(req.body?.dmId ?? '').trim();
    if (!userId && !messageId && !dmMessageId && !dmId)
      return fail(res, 400, 'Pick what to report.');

    let targetUserId = null;
    let guildId = null;
    let groupDmId = null;
    let groupDmName = null;

    if (messageId) {
      const row = await one('SELECT * FROM messages WHERE id = $1', [messageId]);
      if (!row) return fail(res, 404, 'Message not found.');
      const channel = await channelFor(row.channel_id, req.user.id);
      if (!channel) return fail(res, 404, 'Message not found.');
      targetUserId = row.author_id;
      guildId = channel.guild_id;
    }

    if (dmMessageId) {
      const row = await one('SELECT * FROM dm_messages WHERE id = $1', [dmMessageId]);
      if (!row) return fail(res, 404, 'Message not found.');
      if (!(await dmForUser(row.dm_id, req.user.id))) return fail(res, 404, 'Message not found.');
      targetUserId = row.author_id;
      // A message in a group report keeps its group, not only the message.
      const group = await one('SELECT * FROM dms WHERE id = $1 AND is_group = TRUE', [row.dm_id]);
      if (group) {
        groupDmId = group.id;
        groupDmName = group.name ?? null;
      }
    }

    if (dmId) {
      const dm = await one('SELECT * FROM dms WHERE id = $1 AND is_group = TRUE', [dmId]);
      if (!dm || !(await dmForUser(dm.id, req.user.id)))
        return fail(res, 404, 'Conversation not found.');
      if (groupDmId && groupDmId !== dm.id) return fail(res, 400, 'Pick one conversation.');
      groupDmId = dm.id;
      groupDmName = dm.name ?? null;
    }

    if (userId && userId !== targetUserId) {
      const target = await one('SELECT id FROM users WHERE id = $1', [userId]);
      if (!target) return fail(res, 404, 'No such person.');
      if (!targetUserId) targetUserId = target.id;
    }

    if (!targetUserId && !groupDmId) return fail(res, 400, 'Pick what to report.');
    if (targetUserId === req.user.id) return fail(res, 400, 'You cannot report yourself.');

    // The same report twice in ten minutes is one report, not two.
    const already = await one(
      `SELECT 1 AS sent FROM reports
        WHERE reporter_id = $1 AND reason = $2 AND created_at > $3
          AND target_user_id IS NOT DISTINCT FROM $4
          AND message_id IS NOT DISTINCT FROM $5
          AND dm_message_id IS NOT DISTINCT FROM $6
          AND dm_id IS NOT DISTINCT FROM $7`,
      [
        req.user.id,
        reason,
        now() - 10 * 60_000,
        targetUserId,
        messageId || null,
        dmMessageId || null,
        groupDmId,
      ],
    );
    if (already) return res.json({ ok: true });

    const context = await buildReportContext({
      messageId: messageId || null,
      dmMessageId: dmMessageId || null,
      groupDmId,
    });
    await run(
      `INSERT INTO reports
         (id, reporter_id, target_user_id, message_id, dm_message_id, dm_id, dm_name, guild_id, reason, note, context, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        crypto.randomUUID(),
        req.user.id,
        targetUserId,
        messageId || null,
        dmMessageId || null,
        groupDmId,
        groupDmName,
        guildId,
        reason,
        note,
        context ? JSON.stringify(context) : null,
        now(),
      ],
    );
    res.status(201).json({ ok: true });
  });

  router.get('/reports/mine', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT id, reason, created_at FROM reports WHERE reporter_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id],
    );
    res.json({
      reports: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        createdAt: row.created_at,
        status: 'received',
      })),
    });
  });

  /* ------------------------------------------------------ public directory */

  // A listing can be abusive, and its owner may not act. The operator can
  // remove any server from the public list without being a member of it. The
  // removal sticks: the owner cannot list it again until the operator restores
  // it. The list below includes blocked servers so the operator can find them.
  router.get('/admin/directory', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to read.');

    const rows = await all(
      `SELECT g.id, g.name, g.directory_blurb, g.directory_blocked,
              owner.id AS owner_id, owner.username AS owner_username,
              owner.display_name AS owner_name,
              (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
         FROM guilds g JOIN users owner ON owner.id = g.owner_id
        WHERE g.listed = TRUE OR g.directory_blocked = TRUE
        ORDER BY g.directory_blocked DESC, g.name ASC
        LIMIT 100`,
    );
    res.json({
      servers: rows.map((row) => ({
        id: row.id,
        name: row.name,
        blurb: row.directory_blurb ?? '',
        memberCount: row.member_count ?? 0,
        blocked: Boolean(row.directory_blocked),
        owner: {
          id: row.owner_id,
          username: row.owner_username,
          displayName: row.owner_name,
        },
      })),
    });
  });

  router.post('/admin/directory/:guildId/remove', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to change.');

    const guild = await one(
      'SELECT id, name, listed, directory_blocked FROM guilds WHERE id = $1',
      [req.params.guildId],
    );
    if (!guild) return fail(res, 404, 'That server is gone.');
    if (!guild.listed && guild.directory_blocked) {
      return fail(res, 409, 'That server is already removed.');
    }
    if (!guild.listed) return fail(res, 404, 'That server is not in the public list.');

    await run('UPDATE guilds SET listed = FALSE, directory_blocked = TRUE WHERE id = $1', [
      guild.id,
    ]);
    await auditLog(guild.id, req.user.id, 'directory_remove');
    forgetDirectory();
    await broadcastGuild(guild.id, { type: 'guild:update', guildId: guild.id });
    res.json({ ok: true, guildId: guild.id });
  });

  // A block does not go away by itself. The operator clears it when a listing
  // is safe again. The server stays private until its owner lists it once more.
  router.post('/admin/directory/:guildId/restore', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to change.');

    const guild = await one('SELECT id, directory_blocked FROM guilds WHERE id = $1', [
      req.params.guildId,
    ]);
    if (!guild) return fail(res, 404, 'That server is gone.');
    if (!guild.directory_blocked) return fail(res, 404, 'That server is not blocked.');

    await run('UPDATE guilds SET directory_blocked = FALSE WHERE id = $1', [guild.id]);
    await auditLog(guild.id, req.user.id, 'directory_restore');
    forgetDirectory();
    await broadcastGuild(guild.id, { type: 'guild:update', guildId: guild.id });
    res.json({ ok: true, guildId: guild.id });
  });

  // The operator can take the people list as a spreadsheet file. It is the
  // same data the operator inbox already shows, in one download.
  router.get('/admin/users.csv', requireAuth, async (req, res) => {
    const operator = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
    if (req.user.username !== operator) return fail(res, 403, 'Not yours to read.');
    const rows = await all(
      `SELECT u.username, u.display_name, u.created_at, u.totp_enabled,
              (SELECT count(*) FROM guild_members m WHERE m.user_id = u.id) AS guilds,
              (SELECT count(*) FROM messages m WHERE m.author_id = u.id) AS messages
         FROM users u
        ORDER BY u.created_at ASC`,
    );
    // A spreadsheet treats a leading =, +, - or @ as a formula. A name is
    // data, not code, so those cells get a harmless apostrophe first.
    const cell = (value) => {
      const raw = String(value ?? '');
      const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const lines = ['username,display_name,joined_at,guilds,messages,two_factor'];
    for (const row of rows) {
      lines.push(
        [
          row.username,
          row.display_name,
          new Date(Number(row.created_at)).toISOString(),
          Number(row.guilds ?? 0),
          Number(row.messages ?? 0),
          row.totp_enabled ? 'yes' : 'no',
        ]
          .map(cell)
          .join(','),
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="cove-users.csv"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(lines.join('\n'));
  });

}
