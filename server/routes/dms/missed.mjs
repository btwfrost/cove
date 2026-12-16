import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { dmForUser } from '../../dm.mjs';

/** Missed direct message calls. */
export function registerMissed(router, ctx) {
  const { requireAuth, fail, rateLimit, now, missedView } = ctx;

  router.get('/dms/:dmId/missed', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const rows = await all(
      `SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_media_id AS avatar_media
         FROM dm_missed_calls m
         LEFT JOIN users u ON u.id = m.caller_id
        WHERE m.dm_id = $1 AND m.user_id = $2
        ORDER BY m.created_at DESC LIMIT 5`,
      [dm.id, req.user.id],
    );
    res.json({ missed: await Promise.all(rows.map(missedView)) });
  });

  router.post('/dms/:dmId/missed', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-missed:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const callerId = String(req.body?.callerId ?? '');
    const caller = await one('SELECT * FROM users WHERE id = $1', [callerId]);
    if (!caller) return fail(res, 404, 'No such person.');
    if (callerId === req.user.id) return fail(res, 400, 'You cannot miss your own call.');
    const callerMember = await one('SELECT 1 AS ok FROM dm_members WHERE dm_id = $1 AND user_id = $2', [
      dm.id,
      callerId,
    ]);
    if (!callerMember) return fail(res, 400, 'That person is not in this conversation.');
    const id = crypto.randomUUID();
    const at = now();
    await run(
      'INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, dm.id, req.user.id, callerId, at],
    );
    await run('DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2', [
      req.user.id,
      at - 7 * 24 * 60 * 60_000,
    ]);
    const row = await one(
      `SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_media_id AS avatar_media
         FROM dm_missed_calls m LEFT JOIN users u ON u.id = m.caller_id WHERE m.id = $1`,
      [id],
    );
    res.status(201).json({ missed: await missedView(row) });
  });

  router.delete('/dms/:dmId/missed/:missedId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    await run('DELETE FROM dm_missed_calls WHERE id = $1 AND dm_id = $2 AND user_id = $3', [
      req.params.missedId,
      dm.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  });
}
