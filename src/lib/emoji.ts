import type { Guild, GuildEmoji } from './types';

/**
 * The same name can be used by two servers, so a message looks the name up in
 * its own server first. Without one (a direct message) every server the person
 * is in can supply the picture. A WeakMap keeps the lookup off the render
 * path: the guild list changes only on a server change.
 */
const cache = new WeakMap<Guild[], Map<string, Map<string, GuildEmoji>>>();

export function emojiIndex(
  guilds: Guild[],
  onlyGuildId?: string,
): ReadonlyMap<string, GuildEmoji> {
  let byGuild = cache.get(guilds);
  if (!byGuild) {
    byGuild = new Map();
    cache.set(guilds, byGuild);
  }
  const key = onlyGuildId ?? '';
  const hit = byGuild.get(key);
  if (hit) return hit;
  const map = new Map<string, GuildEmoji>();
  for (const guild of guilds) {
    if (onlyGuildId && guild.id !== onlyGuildId) continue;
    for (const emoji of guild.emojis ?? []) {
      if (!map.has(emoji.name)) map.set(emoji.name, emoji);
    }
  }
  byGuild.set(key, map);
  return map;
}

/** The names a server may use: short, lowercase, easy to type. */
export const EMOJI_NAME = /^[a-z0-9_]{2,24}$/;

/** A file name becomes a usable emoji name: party-parrot.png → party_parrot. */
export function emojiNameFromFile(name: string): string {
  return name
    .replace(/\.[a-z0-9]+$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
}
