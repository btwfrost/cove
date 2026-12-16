import { previewDiscord } from './preview.mjs';
import { importDiscord } from './importGuild.mjs';

export function addDiscordImportRoutes(router, deps) {
  const { requireAuth, fail, rateLimit } = deps;

  router.post('/import/discord/preview', requireAuth, async (req, res) => {
    if (!rateLimit(`discord-preview:${req.user.id}`, 10, 60_000)) {
      return fail(res, 429, 'Too many previews. Wait a minute.');
    }
    try {
      const preview = await previewDiscord(req.body?.guildId, req.body?.token);
      res.json({ preview });
    } catch (error) {
      return fail(res, error?.status ?? 502, error?.message ?? 'Could not read that Discord server.');
    }
  });

  router.post('/import/discord', requireAuth, async (req, res) => {
    if (!rateLimit(`discord-import:${req.user.id}`, 3, 60_000)) {
      return fail(res, 429, 'Too many imports. Wait a minute.');
    }
    try {
      const result = await importDiscord({
        userId: req.user.id,
        guildId: req.body?.guildId,
        token: req.body?.token,
        deps,
      });
      const guild = await deps.guildPayload(result.guildId, req.user.id);
      res.status(201).json({
        guild,
        counts: result.structure.counts,
        warnings: result.structure.warnings,
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      console.error('[discord-import] failed', error?.message ?? error);
      return fail(res, 500, 'Could not finish the Discord import.');
    }
  });
}
