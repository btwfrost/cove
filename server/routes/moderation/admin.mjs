import { all, one, tx } from '../../db.mjs';
import { broadcastGuild } from '../../hub.mjs';
import { forgetDirectory } from '../../directory.mjs';
import { operatorName } from './shared.mjs';
import { writeOperatorAudit } from '../../operatorAudit.mjs';

/** Operator tools for the public server directory and people export. */
export function registerAdminRoutes(router, deps) {
  const { requireAuth, fail, auditLog } = deps;

  // A listing can be abusive, and its owner may not act. The operator can
  // remove any server from the public list without being a member of it. The
  // removal sticks: the owner cannot list it again until the operator restores
  // it. The list below includes blocked servers so the operator can find them.
  router.get('/admin/directory', requireAuth, async (req, res) => {
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to read.');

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
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to change.');

    const guild = await one(
      'SELECT id, name, listed, directory_blocked FROM guilds WHERE id = $1',
      [req.params.guildId],
    );
    if (!guild) return fail(res, 404, 'That server is gone.');
    if (!guild.listed && guild.directory_blocked) {
      return fail(res, 409, 'That server is already removed.');
    }
    if (!guild.listed) return fail(res, 404, 'That server is not in the public list.');

    await tx(async (client) => {
      await client.query('UPDATE guilds SET listed = FALSE, directory_blocked = TRUE WHERE id = $1', [
        guild.id,
      ]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'directory_remove',
          targetType: 'server',
          targetId: guild.id,
          targetName: guild.name,
          detail: 'Removed from the public directory',
        },
        client,
      );
    });
    await auditLog(guild.id, req.user.id, 'directory_remove');
    forgetDirectory();
    await broadcastGuild(guild.id, { type: 'guild:update', guildId: guild.id });
    res.json({ ok: true, guildId: guild.id });
  });

  // A block does not go away by itself. The operator clears it when a listing
  // is safe again. The server stays private until its owner lists it once more.
  router.post('/admin/directory/:guildId/restore', requireAuth, async (req, res) => {
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to change.');

    const guild = await one('SELECT id, name, directory_blocked FROM guilds WHERE id = $1', [
      req.params.guildId,
    ]);
    if (!guild) return fail(res, 404, 'That server is gone.');
    if (!guild.directory_blocked) return fail(res, 404, 'That server is not blocked.');

    await tx(async (client) => {
      await client.query('UPDATE guilds SET directory_blocked = FALSE WHERE id = $1', [guild.id]);
      await writeOperatorAudit(
        {
          actor: req.user,
          action: 'directory_restore',
          targetType: 'server',
          targetId: guild.id,
          targetName: guild.name,
          detail: 'Allowed to list in the public directory again',
        },
        client,
      );
    });
    await auditLog(guild.id, req.user.id, 'directory_restore');
    forgetDirectory();
    await broadcastGuild(guild.id, { type: 'guild:update', guildId: guild.id });
    res.json({ ok: true, guildId: guild.id });
  });

  // The operator can take the people list as a spreadsheet file. It is the
  // same data the operator inbox already shows, in one download.
  router.get('/admin/users.csv', requireAuth, async (req, res) => {
    if (req.user.username !== operatorName()) return fail(res, 403, 'Not yours to read.');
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
