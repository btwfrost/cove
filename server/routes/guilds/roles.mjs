import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { cleanRoleName } from '../../names.mjs';
import {
  bitsFromNames,
  guildAccess,
  namesFromBits,
  permissionsFor,
} from '../../perms.mjs';

export function addGuildRoleRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    now,
    auditLog,
    afterMembershipChange,
    parsePermissions,
    roleColor,
    shapeRole,
    guildPayload,
  } = deps;

  router.get('/guilds/:guildId/roles', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const mine = await permissionsFor(guildId, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const guild = await guildPayload(guildId, req.user.id);
    res.json({ roles: guild.roles });
  });

  router.post('/guilds/:guildId/roles', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const checkedRole = cleanRoleName(req.body?.name);
    if (!checkedRole.ok) return fail(res, 400, checkedRole.error);
    const name = checkedRole.value;
    const parsed = parsePermissions(req.body?.permissions);
    if (!parsed.ok) return fail(res, 400, `A made role cannot have ${parsed.bad}.`);

    const count = await one('SELECT COUNT(*)::int AS n FROM guild_roles WHERE guild_id = $1', [guildId]);
    if ((count?.n ?? 0) >= 20) return fail(res, 400, 'A server can have 20 made roles.');

    const top = await one(
      'SELECT COALESCE(MAX(position), 100) AS top FROM guild_roles WHERE guild_id = $1',
      [guildId],
    );
    const id = crypto.randomUUID();
    await run(
      'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        id,
        guildId,
        name,
        roleColor(req.body?.color),
        bitsFromNames(parsed.names),
        (top?.top ?? 100) + 10,
        req.body?.hoist === true,
        now(),
      ],
    );
    await auditLog(guildId, req.user.id, 'role_create', id, name);
    await afterMembershipChange(guildId);

    const row = await one('SELECT * FROM guild_roles WHERE id = $1', [id]);
    res.status(201).json({ role: shapeRole(row, 0) });
  });

  // The member list puts the highest role first. A list from the owner sets
  // that order. Every made role must appear once, so a stale page cannot hide
  // or invent one.
  router.put('/guilds/:guildId/roles/order', requireAuth, async (req, res) => {
    const { guildId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    if (!Array.isArray(req.body?.ids)) return fail(res, 400, 'Send the role order.');
    const ids = [...new Set(req.body.ids.map((value) => String(value)))];
    const rows = await all('SELECT id FROM guild_roles WHERE guild_id = $1', [guildId]);
    if (ids.length !== rows.length || rows.some((row) => !ids.includes(row.id))) {
      return fail(res, 400, 'Send every made role once.');
    }
    await tx(async (client) => {
      for (let index = 0; index < ids.length; index += 1) {
        await client.query('UPDATE guild_roles SET position = $1 WHERE id = $2 AND guild_id = $3', [
          (ids.length - index) * 10,
          ids[index],
          guildId,
        ]);
      }
    });
    await auditLog(guildId, req.user.id, 'role_order', null, null, `${ids.length} made roles`);
    await afterMembershipChange(guildId, undefined, true);
    res.json({ ok: true, ids });
  });

  router.patch('/guilds/:guildId/roles/:roleId', requireAuth, async (req, res) => {
    const { guildId, roleId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const row = await one('SELECT * FROM guild_roles WHERE id = $1 AND guild_id = $2', [roleId, guildId]);
    if (!row) return fail(res, 404, 'That role is not in this server.');

    let name = row.name;
    if (req.body?.name !== undefined) {
      const checkedRole = cleanRoleName(req.body.name);
      if (!checkedRole.ok) return fail(res, 400, checkedRole.error);
      name = checkedRole.value;
    }
    const parsed =
      req.body?.permissions === undefined
        ? { ok: true, names: namesFromBits(row.permissions) }
        : parsePermissions(req.body.permissions);
    if (!parsed.ok) return fail(res, 400, `A made role cannot have ${parsed.bad}.`);

    await run(
      'UPDATE guild_roles SET name = $1, color = $2, permissions = $3, hoist = $4 WHERE id = $5',
      [
        name,
        req.body?.color === undefined ? row.color : roleColor(req.body.color),
        bitsFromNames(parsed.names),
        req.body?.hoist === undefined ? Boolean(row.hoist) : req.body.hoist === true,
        roleId,
      ],
    );
    await auditLog(guildId, req.user.id, 'role_edit', roleId, name);
    await afterMembershipChange(guildId, undefined, true);

    const used = await one(
      'SELECT COUNT(*)::int AS n FROM guild_member_roles WHERE guild_id = $1 AND role_id = $2',
      [guildId, roleId],
    );
    const updated = await one('SELECT * FROM guild_roles WHERE id = $1', [roleId]);
    res.json({ role: shapeRole(updated, used?.n ?? 0) });
  });

  router.delete('/guilds/:guildId/roles/:roleId', requireAuth, async (req, res) => {
    const { guildId, roleId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const role = await one('SELECT name FROM guild_roles WHERE id = $1 AND guild_id = $2', [
      roleId,
      guildId,
    ]);
    if (!role) return fail(res, 404, 'That role is not in this server.');
    await run('DELETE FROM guild_roles WHERE id = $1 AND guild_id = $2', [roleId, guildId]);
    await auditLog(guildId, req.user.id, 'role_delete', roleId, role.name);
    await afterMembershipChange(guildId, undefined, true);
    res.json({ ok: true });
  });

  router.put('/guilds/:guildId/members/:userId/roles', requireAuth, async (req, res) => {
    const { guildId, userId } = req.params;
    const access = await guildAccess(guildId, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const target = await permissionsFor(guildId, userId);
    if (!target) return fail(res, 404, 'That person is not in this server.');
    if (!Array.isArray(req.body?.roleIds)) return fail(res, 400, 'Send a list of role ids.');

    const wanted = [...new Set(req.body.roleIds.map((value) => String(value)))];
    if (wanted.length > 20) return fail(res, 400, 'Too many roles for one person.');
    const targetUser = await one('SELECT is_bot FROM users WHERE id = $1', [userId]);
    if (targetUser?.is_bot && wanted.length > 0) {
      return fail(res, 400, 'A bot cannot be given a role.');
    }
    if (wanted.length > 0) {
      const known = await all(
        'SELECT id FROM guild_roles WHERE guild_id = $1 AND id = ANY($2::text[])',
        [guildId, wanted],
      );
      if (known.length !== wanted.length) return fail(res, 400, 'That role is not in this server.');
    }

    await tx(async (client) => {
      // The same membership row lock as voice admission closes the gap where a
      // join reads old roles while this change is in flight.
      await client.query(
        'SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR UPDATE',
        [guildId, userId],
      );
      await client.query('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
        guildId,
        userId,
      ]);
      for (const roleId of wanted) {
        await client.query(
          'INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3)',
          [guildId, userId, roleId],
        );
      }
    });
    const named = await one('SELECT display_name FROM users WHERE id = $1', [userId]);
    await auditLog(
      guildId,
      req.user.id,
      'roles_update',
      userId,
      named?.display_name ?? null,
      `${wanted.length} role${wanted.length === 1 ? '' : 's'}`,
    );
    await afterMembershipChange(guildId, undefined, userId);
    res.json({ ok: true, roleIds: wanted });
  });
}
