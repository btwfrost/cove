import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { guildAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';
import {
  MAX_AUTOMOD_RULES,
  parseRuleInput,
  ruleView,
} from '../../automod.mjs';

/** AutoMod rule management. Only the owner and admins may read or change rules. */
export function addGuildAutoModRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, auditLog } = deps;

  async function manager(guildId, user, res) {
    const access = await guildAccess(guildId, user.id, 'manageGuild');
    if (!access.ok) {
      fail(res, access.status, access.error);
      return null;
    }
    const blocked = await adminNeedsTwoFactor(guildId, access, user);
    if (blocked) {
      fail(res, 403, blocked);
      return null;
    }
    return access;
  }

  router.get('/guilds/:guildId/automod', requireAuth, async (req, res) => {
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const rows = await all(
      'SELECT * FROM guild_automod_rules WHERE guild_id = $1 ORDER BY created_at ASC',
      [req.params.guildId],
    );
    res.json({ rules: rows.map(ruleView) });
  });

  router.post('/guilds/:guildId/automod', requireAuth, async (req, res) => {
    if (!rateLimit(`automod:${req.user.id}`, 30, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const count = await one(
      'SELECT count(*)::int AS n FROM guild_automod_rules WHERE guild_id = $1',
      [req.params.guildId],
    );
    if ((count?.n ?? 0) >= MAX_AUTOMOD_RULES) {
      return fail(res, 400, `A server can hold ${MAX_AUTOMOD_RULES} AutoMod rules. Remove one first.`);
    }
    const parsed = parseRuleInput(req.body);
    if (!parsed.ok) return fail(res, 400, parsed.error);
    const rule = parsed.value;
    const id = crypto.randomUUID();
    await run(
      `INSERT INTO guild_automod_rules
         (id, guild_id, name, kind, words, threshold, action, timeout_minutes, enabled, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        id,
        req.params.guildId,
        rule.name,
        rule.kind,
        rule.words,
        rule.threshold,
        rule.action,
        rule.timeout_minutes,
        rule.enabled,
        req.user.id,
        now(),
      ],
    );
    await auditLog(req.params.guildId, req.user.id, 'automod_rule_create', id, rule.name);
    const row = await one('SELECT * FROM guild_automod_rules WHERE id = $1', [id]);
    res.status(201).json({ rule: ruleView(row) });
  });

  router.patch('/guilds/:guildId/automod/:ruleId', requireAuth, async (req, res) => {
    if (!rateLimit(`automod:${req.user.id}`, 30, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const existing = await one(
      'SELECT * FROM guild_automod_rules WHERE id = $1 AND guild_id = $2',
      [req.params.ruleId, req.params.guildId],
    );
    if (!existing) return fail(res, 404, 'AutoMod rule not found.');
    const body = req.body ?? {};
    const merged = {
      name: body.name ?? existing.name,
      kind: body.kind ?? existing.kind,
      words: body.words !== undefined ? body.words : String(existing.words ?? '').split('\n'),
      threshold: body.threshold ?? existing.threshold,
      action: body.action ?? existing.action,
      timeoutMinutes:
        body.timeoutMinutes !== undefined ? body.timeoutMinutes : existing.timeout_minutes,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : Boolean(existing.enabled),
    };
    const parsed = parseRuleInput(merged, existing);
    if (!parsed.ok) return fail(res, 400, parsed.error);
    const rule = parsed.value;
    await run(
      `UPDATE guild_automod_rules SET
         name = $1, kind = $2, words = $3, threshold = $4, action = $5,
         timeout_minutes = $6, enabled = $7
       WHERE id = $8 AND guild_id = $9`,
      [
        rule.name,
        rule.kind,
        rule.words,
        rule.threshold,
        rule.action,
        rule.timeout_minutes,
        rule.enabled,
        existing.id,
        req.params.guildId,
      ],
    );
    await auditLog(req.params.guildId, req.user.id, 'automod_rule_update', existing.id, rule.name);
    const row = await one('SELECT * FROM guild_automod_rules WHERE id = $1', [existing.id]);
    res.json({ rule: ruleView(row) });
  });

  router.delete('/guilds/:guildId/automod/:ruleId', requireAuth, async (req, res) => {
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const removed = await one(
      'DELETE FROM guild_automod_rules WHERE id = $1 AND guild_id = $2 RETURNING name',
      [req.params.ruleId, req.params.guildId],
    );
    if (!removed) return fail(res, 404, 'AutoMod rule not found.');
    await auditLog(req.params.guildId, req.user.id, 'automod_rule_delete', req.params.ruleId, removed.name);
    res.json({ ok: true });
  });
}
