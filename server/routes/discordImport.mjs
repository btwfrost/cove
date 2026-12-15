import crypto from 'node:crypto';
import { one, pickColor, run, tx } from '../db.mjs';
import { saveMedia } from '../mediaStore.mjs';
import { planMaxGuilds } from '../billing.mjs';
import { cleanChannelName, cleanGuildName, cleanRoleName, cleanVoiceName } from '../names.mjs';

/**
 * Discord structure import.
 *
 * The owner supplies a bot token that is already in their Discord server. The
 * token is used for this one request and never stored or logged. This first
 * release copies structure only, never other people's messages or accounts.
 */

const DISCORD_API = String(process.env.DISCORD_API_BASE || 'https://discord.com/api/v10').replace(
  /\/$/,
  '',
);
// The picture host is separate from the API. A test points both at a local
// server; a deployment keeps Discord's own CDN.
const DISCORD_MEDIA = String(
  process.env.DISCORD_MEDIA_BASE || 'https://cdn.discordapp.com',
).replace(/\/$/, '');
const MAX_ROLES = 20;
const MAX_EMOJIS = 50;
const EMOJI_NAME = /^[a-z0-9_]{2,24}$/;
const EMOJI_PATH = /^\/emojis\/\d{17,20}\.(png|gif)$/;

/** The URL is built here, never taken from Discord, and must point at one emoji. */
function emojiUrl(id, animated) {
  return `${DISCORD_MEDIA}/emojis/${id}.${animated ? 'gif' : 'png'}?size=64`;
}

function validEmojiUrl(value) {
  try {
    const url = new URL(value);
    const expected = new URL(DISCORD_MEDIA).origin;
    return (
      url.origin === expected && EMOJI_PATH.test(url.pathname) && url.search === '?size=64'
    );
  } catch {
    return false;
  }
}

function hexColor(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) return '#9aa4b2';
  return `#${number.toString(16).padStart(6, '0').slice(-6)}`;
}

async function discordGet(path, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${DISCORD_API}${path}`, {
      headers: {
        authorization: `Bot ${token}`,
        accept: 'application/json',
        'user-agent': 'CoveImport/1',
      },
      signal: controller.signal,
    });
    if (response.status === 401) {
      const error = new Error('Discord rejected the bot token. Check it and try again.');
      error.status = 400;
      throw error;
    }
    if (response.status === 403) {
      const error = new Error('The bot cannot see that server. Add it to the server first.');
      error.status = 400;
      throw error;
    }
    if (response.status === 404) {
      const error = new Error('Discord did not find that server for this bot.');
      error.status = 400;
      throw error;
    }
    if (response.status === 429) {
      const error = new Error('Discord is rate limiting the import. Wait a minute and try again.');
      error.status = 429;
      throw error;
    }
    if (!response.ok) {
      const error = new Error('Discord did not answer the import request.');
      error.status = 502;
      throw error;
    }
    return response.json();
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeout = new Error('Discord took too long to answer.');
      timeout.status = 504;
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function validGuildId(value) {
  return /^\d{17,20}$/.test(String(value ?? ''));
}

function validToken(value) {
  return /^[A-Za-z0-9._-]{20,200}$/.test(String(value ?? ''));
}

/** Discord emoji names allow dots and spaces; Cove names use underscores. */
function cleanEmojiName(value) {
  const name = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24);
  return EMOJI_NAME.test(name) ? name : null;
}

/**
 * Read the server and turn Discord's shape into the layout Cove can make.
 * Nothing is written here, so a preview is safe and repeatable.
 */
export async function previewDiscord(guildId, token) {
  if (!validGuildId(guildId)) {
    const error = new Error('Enter the Discord server ID (17 to 20 digits).');
    error.status = 400;
    throw error;
  }
  if (!validToken(token)) {
    const error = new Error('Enter a valid Discord bot token.');
    error.status = 400;
    throw error;
  }

  const [guild, rawChannels, rawRoles, rawEmojis] = await Promise.all([
    discordGet(`/guilds/${guildId}`, token),
    discordGet(`/guilds/${guildId}/channels`, token),
    discordGet(`/guilds/${guildId}/roles`, token),
    // Reading custom emoji needs Manage Expressions. A bot without it can
    // still copy the structure, so a refusal here is not fatal.
    discordGet(`/guilds/${guildId}/emojis`, token).catch(() => null),
  ]);
  if (!Array.isArray(rawChannels) || !Array.isArray(rawRoles)) {
    const error = new Error('Discord sent an unexpected answer.');
    error.status = 502;
    throw error;
  }

  const warnings = [];
  const categoryRows = rawChannels
    .filter((channel) => channel?.type === 4)
    .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0));
  const categories = [];
  const categoryIndex = new Map();
  for (const row of categoryRows) {
    const checked = cleanChannelName(String(row.name ?? ''));
    if (!checked.ok) {
      warnings.push(`Skipped category “${String(row.name ?? '')}”: that name is not allowed.`);
      continue;
    }
    categoryIndex.set(row.id, categories.length);
    categories.push({ name: checked.value, position: Number(row.position) || 0 });
  }

  const channels = [];
  for (const row of rawChannels
    .filter((channel) => channel?.type !== 4)
    .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0))) {
    let type = null;
    if (row.type === 0 || row.type === 5) type = 'text';
    if (row.type === 2 || row.type === 13) type = 'voice';
    if (!type) {
      if (row.type === 15) warnings.push(`Skipped forum “${row.name}”: forums are not in Cove.`);
      continue;
    }
    const checked =
      type === 'voice'
        ? cleanVoiceName(String(row.name ?? ''))
        : cleanChannelName(String(row.name ?? ''));
    if (!checked.ok) {
      warnings.push(`Skipped channel “${String(row.name ?? '')}”: that name is not allowed.`);
      continue;
    }
    const parent = row.parent_id ? categoryIndex.get(row.parent_id) : null;
    channels.push({
      name: checked.value,
      type,
      topic: String(row.topic ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
      position: Number(row.position) || 0,
      slowmode: Math.max(0, Math.min(3600, Number(row.rate_limit_per_user) || 0)),
      categoryIndex: Number.isInteger(parent) ? parent : null,
    });
  }
  if (!channels.some((channel) => channel.type === 'text')) {
    channels.push({ name: 'general', type: 'text', topic: '', position: 0, slowmode: 0, categoryIndex: null });
    warnings.push('No text channel could be copied, so Cove added #general.');
  }

  const roles = [];
  for (const row of rawRoles.sort((a, b) => (Number(b.position) || 0) - (Number(a.position) || 0))) {
    if (String(row.id) === String(guildId)) continue; // @everyone is not a Cove role.
    let checked = cleanRoleName(String(row.name ?? ''));
    if (!checked.ok) {
      // “Mod”, “Staff” and a few other names are kept for Cove's own roles.
      // Keep the Discord role with a clear suffix instead of losing it.
      const fallback = cleanRoleName(`${String(row.name ?? '').slice(0, 24)} (Discord)`);
      if (fallback.ok) {
        warnings.push(`Renamed role “${String(row.name ?? '')}” to “${fallback.value}”.`);
        checked = fallback;
      } else {
        warnings.push(`Skipped role “${String(row.name ?? '')}”: that name is not allowed.`);
        continue;
      }
    }
    if (roles.length >= MAX_ROLES) {
      warnings.push(`Kept the top ${MAX_ROLES} roles. Cove allows 20 custom roles.`);
      break;
    }
    roles.push({
      name: checked.value,
      color: hexColor(row.color),
      position: Number(row.position) || 0,
      hoist: row.hoist === true,
    });
  }
  if (roles.some((role) => role.name.toLowerCase() === 'member' || role.name.toLowerCase() === 'admin')) {
    warnings.push('Roles called Member or Admin may overlap with Cove built-in roles.');
  }

  const emojis = [];
  if (rawEmojis === null) {
    warnings.push('Custom emoji could not be read. The bot needs Manage Expressions.');
  } else {
    for (const row of Array.isArray(rawEmojis) ? rawEmojis : []) {
      if (emojis.length >= MAX_EMOJIS) {
        warnings.push(`Kept the first ${MAX_EMOJIS} custom emoji.`);
        break;
      }
      const name = cleanEmojiName(row?.name);
      if (!name) {
        warnings.push(`Skipped emoji “${String(row?.name ?? '')}”: that name is not allowed.`);
        continue;
      }
      if (emojis.some((emoji) => emoji.name === name)) {
        warnings.push(`Skipped a second emoji called “${name}”.`);
        continue;
      }
      if (!/^\d{17,20}$/.test(String(row?.id ?? ''))) continue;
      const url = emojiUrl(row.id, row.animated);
      if (!validEmojiUrl(url)) continue;
      emojis.push({ name, url });
    }
  }

  const nameCheck = cleanGuildName(String(guild.name ?? ''));
  const name = nameCheck.ok ? nameCheck.value : 'Imported from Discord';
  return {
    guildId: String(guildId),
    name,
    iconUrl:
      guild.icon && /^(a_)?[a-f0-9]{32}$/i.test(String(guild.icon))
        ? `${DISCORD_MEDIA}/icons/${guildId}/${guild.icon}.png?size=256`
        : null,
    categories,
    channels,
    roles,
    emojis,
    warnings: [
      ...warnings,
      'Members are not copied. Invite them to the new Cove server yourself.',
      'Old messages are not copied in this first release.',
      'Discord role permissions are not copied. Check each role in Cove.',
    ],
    counts: {
      categories: categories.length,
      channels: channels.length,
      roles: roles.length,
      emojis: emojis.length,
    },
  };
}

/** Creates the Cove server and writes the previewed structure in one transaction. */
export async function importDiscord({ userId, guildId, token, deps }) {
  const structure = await previewDiscord(guildId, token);
  const account = await one('SELECT plan FROM users WHERE id = $1', [userId]);
  const maxServers = planMaxGuilds(account?.plan);
  const ownedRow = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [userId]);
  if ((ownedRow?.n ?? 0) >= maxServers) {
    const error = new Error(
      `Your plan allows ${maxServers} servers. Delete one or upgrade to import another.`,
    );
    error.status = 400;
    throw error;
  }

  const coveGuildId = await deps.createGuildFor(
    userId,
    structure.name,
    pickColor(structure.guildId),
  );
  try {
    await tx(async (client) => {
      await client.query('DELETE FROM channels WHERE guild_id = $1', [coveGuildId]);
      await client.query('DELETE FROM channel_categories WHERE guild_id = $1', [coveGuildId]);
      await client.query('DELETE FROM guild_roles WHERE guild_id = $1', [coveGuildId]);

      const categoryIds = [];
      for (const category of structure.categories) {
        const categoryId = crypto.randomUUID();
        categoryIds.push(categoryId);
        await client.query(
          'INSERT INTO channel_categories (id, guild_id, name, position, created_at) VALUES ($1, $2, $3, $4, $5)',
          [categoryId, coveGuildId, category.name, category.position, Date.now()],
        );
      }

      let welcomeId = null;
      let firstTextId = null;
      for (const channel of structure.channels) {
        const channelId = crypto.randomUUID();
        const categoryId =
          Number.isInteger(channel.categoryIndex) && channel.categoryIndex >= 0
            ? categoryIds[channel.categoryIndex] ?? null
            : null;
        await client.query(
          `INSERT INTO channels
             (id, guild_id, name, type, topic, position, slowmode_seconds, category_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            channelId,
            coveGuildId,
            channel.name,
            channel.type,
            channel.topic,
            channel.position,
            channel.slowmode,
            categoryId,
            Date.now(),
          ],
        );
        if (channel.type === 'text') {
          if (channel.name.toLowerCase() === 'welcome') welcomeId = channelId;
          if (!firstTextId) firstTextId = channelId;
        }
      }
      if (!firstTextId) {
        firstTextId = crypto.randomUUID();
        await client.query(
          "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 0, $3)",
          [firstTextId, coveGuildId, Date.now()],
        );
      }
      await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [
        welcomeId ?? firstTextId,
        coveGuildId,
      ]);
      for (const role of structure.roles) {
        await client.query(
          'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [
            crypto.randomUUID(),
            coveGuildId,
            role.name,
            role.color,
            0,
            role.position,
            role.hoist === true,
            Date.now(),
          ],
        );
      }
    });
  } catch (error) {
    await run('DELETE FROM guilds WHERE id = $1', [coveGuildId]).catch(() => undefined);
    throw error;
  }
  const warnings = [...structure.warnings];
  // Pictures are fetched after the structure, so one failed emoji does not
  // roll back the server the owner just made.
  let emojiCount = 0;
  for (const [index, emoji] of structure.emojis.entries()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      let bytes;
      try {
        const response = await fetch(emoji.url, {
          headers: { accept: 'image/png,image/gif', 'user-agent': 'CoveImport/1' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Discord did not send the emoji.');
        bytes = Buffer.from(await response.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
      if (bytes.length === 0 || bytes.length > 512 * 1024) throw new Error('Too large.');
      const mime = deps.imageMime(bytes);
      if (!mime) throw new Error('Not a picture.');
      const mediaId = crypto.randomUUID();
      await saveMedia({
        id: mediaId,
        ownerId: userId,
        kind: 'emoji',
        mime,
        bytes,
        createdAt: Date.now(),
      });
      await run(
        `INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [crypto.randomUUID(), coveGuildId, emoji.name, mediaId, userId, Date.now(), index + 1],
      );
      emojiCount += 1;
    } catch {
      warnings.push(`The emoji “${emoji.name}” could not be copied.`);
    }
  }
  if (emojiCount) {
    warnings.push(`${emojiCount} custom emoji copied. They are in Server settings → Emoji.`);
  }
  if (structure.iconUrl) {
    try {
      // The URL is built only from Discord's numeric server id and its hex
      // icon hash, so a preview cannot point the server at another host.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      let response;
      let bytes;
      try {
        response = await fetch(structure.iconUrl, {
          headers: { accept: 'image/png,image/jpeg,image/webp', 'user-agent': 'CoveImport/1' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Discord did not send the icon.');
        bytes = Buffer.from(await response.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
      if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024) {
        throw new Error('The icon is empty or too large.');
      }
      const mime = deps.imageMime(bytes);
      if (!mime) throw new Error('The icon is not a supported picture.');
      const mediaId = crypto.randomUUID();
      await saveMedia({
        id: mediaId,
        ownerId: userId,
        kind: 'icon',
        mime,
        bytes,
        createdAt: Date.now(),
      });
      await run('UPDATE guilds SET icon_media_id = $1 WHERE id = $2', [mediaId, coveGuildId]);
    } catch {
      warnings.push('The server icon could not be copied. Add one in the server settings.');
    }
  }

  return { structure: { ...structure, warnings }, guildId: coveGuildId };
}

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
