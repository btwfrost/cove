import { cleanChannelName, cleanGuildName, cleanRoleName, cleanVoiceName } from '../../names.mjs';
import {
  DISCORD_MEDIA,
  MAX_EMOJIS,
  MAX_ROLES,
  cleanEmojiName,
  discordGet,
  emojiUrl,
  hexColor,
  validEmojiUrl,
  validGuildId,
  validToken,
} from './shared.mjs';

/**
 * Discord structure import.
 *
 * The owner supplies a bot token that is already in their Discord server. The
 * token is used for this one request and never stored or logged. This first
 * release copies structure only, never other people's messages or accounts.
 */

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
