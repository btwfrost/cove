import { all, run } from '../../db.mjs';
import { dmForUser } from '../../dm.mjs';
import { channelAccess } from '../../perms.mjs';

/** Drafts and scheduled messages. */
export function registerDraftRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, channelFor, MAX_MESSAGE } = deps;

  function validScope(scope) {
    return /^(channel|dm):[A-Za-z0-9-]{8,64}$/.test(String(scope ?? ''));
  }

  router.get('/drafts', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT scope, content, updated_at FROM message_drafts WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 200',
      [req.user.id],
    );
    res.json({
      drafts: rows.map((row) => ({ scope: row.scope, content: row.content, updatedAt: row.updated_at })),
    });
  });

  router.put('/drafts', requireAuth, async (req, res) => {
    if (!rateLimit(`drafts:${req.user.id}`, 240, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const scope = String(req.body?.scope ?? '');
    if (!validScope(scope)) return fail(res, 400, 'That draft is not valid.');
    const [kind, targetId] = scope.split(':');
    if (kind === 'channel') {
      const channel = await channelFor(targetId, req.user.id);
      if (!channel || !(await channelAccess(channel.id, channel.guild_id, req.user.id, 'viewChannel')).ok)
        return fail(res, 404, 'Channel not found.');
    } else {
      const dm = await dmForUser(targetId, req.user.id);
      if (!dm) return fail(res, 404, 'Conversation not found.');
    }
    const content = typeof req.body?.content === 'string' ? req.body.content.slice(0, MAX_MESSAGE) : '';
    if (!content.trim()) {
      await run('DELETE FROM message_drafts WHERE user_id = $1 AND scope = $2', [req.user.id, scope]);
      res.json({ ok: true, saved: false });
      return;
    }
    await run(
      `INSERT INTO message_drafts (user_id, scope, content, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, scope) DO UPDATE SET content = EXCLUDED.content, updated_at = EXCLUDED.updated_at`,
      [req.user.id, scope, content, now()],
    );
    res.json({ ok: true, saved: true, updatedAt: now() });
  });
}
