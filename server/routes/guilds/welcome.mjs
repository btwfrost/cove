// Welcome screen settings: a description and a short list of channels that
// new and current members see until they dismiss it.
import { all, one, tx } from '../../db.mjs';
import { guildAccess, channelAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';
import { broadcastGuild } from '../../hub.mjs';

const MAX_CHANNELS = 8;
const WELCOME_TYPES = new Set(['text', 'forum', 'voice', 'stage']);

function cleanLine(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanBlock(value, max) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

async function configuredChannels(guildId) {
  const rows = await all(
    `SELECT w.channel_id, w.description, c.name, c.type, c.position, c.created_at
       FROM guild_welcome_channels w
       JOIN channels c ON c.id = w.channel_id
      WHERE w.guild_id = $1
      ORDER BY w.position ASC, c.created_at ASC`,
    [guildId],
  );
  return rows;
}

export function addGuildWelcomeRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, auditLog } = deps;

  router.get('/guilds/:guildId/welcome', requireAuth, async (req, res) => {
    const guildId = req.params.guildId;
    const mine = await one('SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
      guildId,
      req.user.id,
    ]);
    if (!mine) return fail(res, 404, 'Server not found.');
    const guild = await one(
      'SELECT welcome_enabled, welcome_description FROM guilds WHERE id = $1',
      [guildId],
    );
    if (!guild) return fail(res, 404, 'Server not found.');
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    const isManager = access.ok && !(await adminNeedsTwoFactor(guildId, access, req.user));
    if (!guild.welcome_enabled && !isManager) {
      return res.json({ enabled: false, description: '', channels: [], canEdit: false });
    }
    const rows = await configuredChannels(guildId);
    const channels = [];
    for (const row of rows) {
      if (!isManager) {
        const seen = await channelAccess(row.channel_id, guildId, req.user.id, 'viewChannel');
        if (!seen.ok) continue;
      }
      if (!WELCOME_TYPES.has(row.type)) continue;
      channels.push({
        id: row.channel_id,
        name: row.name,
        type: row.type,
        description: row.description ?? '',
      });
    }
    res.json({
      enabled: Boolean(guild.welcome_enabled),
      description: guild.welcome_description ?? '',
      channels,
      canEdit: isManager,
    });
  });

  router.put('/guilds/:guildId/welcome', requireAuth, async (req, res) => {
    const guildId = req.params.guildId;
    if (!rateLimit(`welcome:${req.user.id}`, 20, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const access = await guildAccess(guildId, req.user.id, 'manageGuild');
    if (!access.ok) return fail(res, access.status, access.error);
    const blocked = await adminNeedsTwoFactor(guildId, access, req.user);
    if (blocked) return fail(res, 403, blocked);
    const guild = await one('SELECT id FROM guilds WHERE id = $1', [guildId]);
    if (!guild) return fail(res, 404, 'Server not found.');

    const enabled = req.body?.enabled === true;
    const description = cleanBlock(req.body?.description, 300);
    const rawChannels = req.body?.channels ?? [];
    if (!Array.isArray(rawChannels)) return fail(res, 400, 'Channels must be a list.');
    if (rawChannels.length > MAX_CHANNELS) {
      return fail(res, 400, `Pick up to ${MAX_CHANNELS} channels for the welcome screen.`);
    }
    if (enabled && !description && rawChannels.length === 0) {
      return fail(res, 400, 'Add a description or a channel for the welcome screen.');
    }
    const picked = [];
    const seen = new Set();
    for (const entry of rawChannels) {
      const channelId = String(entry?.channelId ?? '').trim();
      if (!deps.UUID.test(channelId)) return fail(res, 400, 'That channel is not valid.');
      if (seen.has(channelId)) return fail(res, 400, 'Each channel can be listed once.');
      seen.add(channelId);
      const channel = await one(
        'SELECT id, name, type FROM channels WHERE id = $1 AND guild_id = $2',
        [channelId, guildId],
      );
      if (!channel || !WELCOME_TYPES.has(channel.type)) {
        return fail(res, 400, 'Pick channels that belong to this server.');
      }
      picked.push({
        channelId,
        name: channel.name,
        type: channel.type,
        description: cleanLine(entry?.description, 120),
      });
    }
    await tx(async (client) => {
      await client.query(
        'UPDATE guilds SET welcome_enabled = $1, welcome_description = $2 WHERE id = $3',
        [enabled, description, guildId],
      );
      await client.query('DELETE FROM guild_welcome_channels WHERE guild_id = $1', [guildId]);
      for (let index = 0; index < picked.length; index += 1) {
        const entry = picked[index];
        await client.query(
          `INSERT INTO guild_welcome_channels (guild_id, channel_id, description, position)
           VALUES ($1, $2, $3, $4)`,
          [guildId, entry.channelId, entry.description, index],
        );
      }
    });
    await auditLog(
      guildId,
      req.user.id,
      'welcome_update',
      guildId,
      enabled ? 'Welcome screen on' : 'Welcome screen off',
      `${picked.length} channel${picked.length === 1 ? '' : 's'}`,
    );
    await broadcastGuild(guildId, { type: 'guild:welcome', guildId });
    res.json({
      enabled,
      description,
      channels: picked.map(({ channelId, name, type, description: text }) => ({
        id: channelId,
        name,
        type,
        description: text,
      })),
      canEdit: true,
    });
  });
}
