import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { parseContext, operatorName } from './shared.mjs';
import { writeOperatorAudit } from '../../operatorAudit.mjs';

/** Private contact notes and the operator inboxes. */
export function registerInboxRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, contactText, CONTACT_TOPICS } = deps;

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
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to read.');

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
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to read.');

    const rows = await all(
      `SELECT r.*,
              reporter.username AS reporter_username,
              reporter.display_name AS reporter_name,
              target.username AS target_username,
              target.display_name AS target_name,
              g.name AS guild_name,
              COALESCE(grp.name, r.dm_name) AS resolved_dm_name,
              EXISTS (SELECT 1 FROM messages m WHERE m.id = r.message_id) AS message_exists,
              EXISTS (SELECT 1 FROM dm_messages dm WHERE dm.id = r.dm_message_id) AS dm_message_exists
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
        messageExists: Boolean(row.message_id && row.message_exists),
        dmMessageExists: Boolean(row.dm_message_id && row.dm_message_exists),
        context: parseContext(row.context),
        operatorNote: row.operator_note ?? null,
      })),
    });
  });

  router.patch('/reports/:id', requireAuth, async (req, res) => {
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to change.');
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
    await tx(async (client) => {
      await client.query('UPDATE reports SET handled = $1, operator_note = $2 WHERE id = $3', [
        handled,
        operatorNote,
        req.params.id,
      ]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'report_update',
          targetType: 'report',
          targetId: req.params.id,
          targetName: 'Report',
          detail: `${handled ? 'Handled' : 'Open'}${hasNote ? ', private note saved' : ''}`,
        },
        client,
      );
    });
    res.json({ ok: true, handled, operatorNote });
  });

  router.patch('/contact/:id', requireAuth, async (req, res) => {
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to change.');
    const handled = Boolean(req.body?.handled);
    await tx(async (client) => {
      await client.query('UPDATE contact_messages SET handled = $1 WHERE id = $2', [
        handled,
        req.params.id,
      ]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'contact_update',
          targetType: 'contact',
          targetId: req.params.id,
          targetName: 'Private message',
          detail: handled ? 'Marked handled' : 'Marked new',
        },
        client,
      );
    });
    res.json({ ok: true, handled });
  });
}
