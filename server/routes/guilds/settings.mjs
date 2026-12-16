import { all, one, run } from '../../db.mjs';
import { guildAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

export function addGuildSettingsRoutes(router, deps) {
  const { requireAuth, fail, guildPayload } = deps;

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
}
