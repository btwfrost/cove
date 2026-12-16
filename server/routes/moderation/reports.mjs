import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { dmForUser } from '../../dm.mjs';
import { buildReportContext } from './shared.mjs';

/** User report submission and the reporter's own history. */
export function registerReportRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, channelFor, MAX_NOTE, REPORT_REASONS } = deps;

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
}
