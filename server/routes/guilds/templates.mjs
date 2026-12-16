import crypto from 'node:crypto';
import { all, one, pickColor, run, tx } from '../../db.mjs';
import { invalidateGuildCache } from '../../rooms.mjs';
import { planMaxGuilds } from '../../billing.mjs';
import {
  cleanChannelName,
  cleanGuildName,
  cleanRoleName,
  cleanVoiceName,
} from '../../names.mjs';
import {
  CUSTOM_PERMISSIONS,
  bitsFromNames,
  guildAccess,
  namesFromBits,
} from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';

export function addGuildTemplateRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    now,
    clean,
    createGuildFor,
    guildPayload,
  } = deps;

  async function snapshotLayout(guildId) {
    const categories = await all(
      'SELECT id, name, position FROM channel_categories WHERE guild_id = $1 ORDER BY position, created_at',
      [guildId],
    );
    const categoryIndex = new Map(categories.map((row, index) => [row.id, index]));
    const channels = await all(
      'SELECT name, type, topic, position, slowmode_seconds, category_id FROM channels WHERE guild_id = $1 ORDER BY position, created_at',
      [guildId],
    );
    const roles = await all(
      'SELECT name, color, permissions, position, hoist FROM guild_roles WHERE guild_id = $1 ORDER BY position DESC, created_at',
      [guildId],
    );
    return {
      categories: categories.map((row) => ({ name: row.name, position: row.position })),
      channels: channels.map((row) => ({
        name: row.name,
        type: row.type,
        topic: row.topic ?? '',
        position: row.position,
        slowmode: row.slowmode_seconds ?? 0,
        categoryIndex: row.category_id ? categoryIndex.get(row.category_id) ?? null : null,
      })),
      roles: roles.map((row) => ({
        name: row.name,
        color: row.color,
        permissions: Number(row.permissions) || 0,
        position: row.position,
        hoist: Boolean(row.hoist),
      })),
    };
  }

  router.post('/guilds/:guildId/template', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const guild = await one('SELECT name FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');
    const checked = cleanGuildName(req.body?.name ?? guild.name);
    if (!checked.ok) return fail(res, 400, checked.error);
    const id = crypto.randomUUID();
    const created = now();
    await run(
      'INSERT INTO guild_templates (id, owner_id, name, structure, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, req.user.id, checked.value, JSON.stringify(await snapshotLayout(guildId)), created],
    );
    res.status(201).json({ template: { id, name: checked.value, createdAt: created } });
  });

  router.get('/templates', requireAuth, async (req, res) => {
    const rows = await all(
      'SELECT id, name, created_at FROM guild_templates WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id],
    );
    res.json({
      templates: rows.map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at })),
    });
  });

  router.post('/templates/:id/apply', requireAuth, async (req, res) => {
    const row = await one(
      'SELECT * FROM guild_templates WHERE id = $1 AND owner_id = $2',
      [req.params.id, req.user.id],
    );
    if (!row) return fail(res, 404, 'That template is not yours.');
    const maxServers = planMaxGuilds(req.user.plan);
    const owned = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [
      req.user.id,
    ]);
    if ((owned?.n ?? 0) >= maxServers) {
      return fail(
        res,
        400,
        `Your plan allows ${maxServers} servers. Delete one or upgrade to make another.`,
      );
    }
    let structure = row.structure;
    if (typeof structure === 'string') {
      try {
        structure = JSON.parse(structure);
      } catch {
        return fail(res, 400, 'That template is damaged.');
      }
    }
    if (!structure || !Array.isArray(structure.channels)) {
      return fail(res, 400, 'That template is damaged.');
    }
    const guildId = await createGuildFor(req.user.id, row.name, pickColor(row.id));
    try {
      await tx(async (client) => {
        await client.query('DELETE FROM channels WHERE guild_id = $1', [guildId]);
        await client.query('DELETE FROM channel_categories WHERE guild_id = $1', [guildId]);
        await client.query('DELETE FROM guild_roles WHERE guild_id = $1', [guildId]);
        const categoryIds = [];
        for (const category of Array.isArray(structure.categories) ? structure.categories : []) {
          const name = clean(String(category?.name ?? ''), 40);
          if (!name) {
            categoryIds.push(null);
            continue;
          }
          const categoryId = crypto.randomUUID();
          categoryIds.push(categoryId);
          await client.query(
            'INSERT INTO channel_categories (id, guild_id, name, position, created_at) VALUES ($1, $2, $3, $4, $5)',
            [categoryId, guildId, name, Number(category?.position) || 0, now()],
          );
        }
        let welcomeId = null;
        let firstTextId = null;
        for (const channel of structure.channels) {
          const type = channel?.type === 'voice' ? 'voice' : 'text';
          const checkedName =
            type === 'voice'
              ? cleanVoiceName(String(channel?.name ?? ''))
              : cleanChannelName(String(channel?.name ?? ''));
          if (!checkedName.ok) continue;
          const name = checkedName.value;
          const channelId = crypto.randomUUID();
          const index = channel?.categoryIndex;
          const categoryId =
            Number.isInteger(index) && index >= 0 ? categoryIds[index] ?? null : null;
          await client.query(
            'INSERT INTO channels (id, guild_id, name, type, topic, position, slowmode_seconds, category_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
            [
              channelId,
              guildId,
              name,
              type,
              clean(String(channel?.topic ?? ''), 200),
              Number(channel?.position) || 0,
              Math.max(0, Math.min(3600, Number(channel?.slowmode) || 0)),
              categoryId,
              now(),
            ],
          );
          if (type === 'text') {
            if (name.toLowerCase() === 'welcome') welcomeId = channelId;
            if (!firstTextId) firstTextId = channelId;
          }
        }
        if (!firstTextId) {
          firstTextId = crypto.randomUUID();
          await client.query(
            "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 0, $3)",
            [firstTextId, guildId, now()],
          );
        }
        await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [
          welcomeId ?? firstTextId,
          guildId,
        ]);
        for (const role of Array.isArray(structure.roles) ? structure.roles : []) {
          const checkedRole = cleanRoleName(String(role?.name ?? ''));
          if (!checkedRole.ok) continue;
          const name = checkedRole.value;
          await client.query(
            'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [
              crypto.randomUUID(),
              guildId,
              name,
              /^#[0-9a-fA-F]{6}$/.test(String(role?.color ?? '')) ? String(role.color) : '#9aa4b2',
              bitsFromNames(
                namesFromBits(Number(role?.permissions) || 0).filter((name) =>
                  CUSTOM_PERMISSIONS.includes(name),
                ),
              ),
              Number(role?.position) || 0,
              role?.hoist === true,
              now(),
            ],
          );
        }
      });
    } catch (error) {
      await run('DELETE FROM guilds WHERE id = $1', [guildId]).catch(() => undefined);
      console.error('[template] could not apply layout', error?.message ?? error);
      return fail(res, 500, 'Could not make the server from that template.');
    }
    invalidateGuildCache(req.user.id);
    const guild = await guildPayload(guildId, req.user.id);
    res.status(201).json({ guild });
  });
}
