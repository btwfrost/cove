import { all } from './db.mjs';

/**
 * Notification levels for one person, one server and one channel.
 *
 * `all`      every mention may send a phone notice
 * `mentions` the same, because Cove only pushes mentions in a server
 * `none`     no phone notice from this server or channel
 *
 * A channel row wins over the server row (channel_id = ''). A row whose
 * `expires_at` has passed is ignored, so a timed mute falls back to the
 * server choice. No active row means `all`, so nothing changes for people who
 * never opened the setting.
 */
export const NOTIFY_LEVELS = ['all', 'mentions', 'none'];

const TTL_MS = 30_000;
const MAX_ENTRIES = 500;
/** @type {Map<string, { at: number, levels: Map<string, { level: string, expiresAt: number | null }> }>} */
const cache = new Map();

/** A saved choice must apply to the next message, not in thirty seconds. */
export function invalidateNotifyPrefs(userId, guildId) {
  if (userId && guildId) cache.delete(`${userId}:${guildId}`);
  else cache.clear();
}

async function readLevels(userId, guildId) {
  let rows = [];
  try {
    rows = await all(
      'SELECT channel_id, level, expires_at FROM notification_prefs WHERE user_id = $1 AND guild_id = $2',
      [userId, guildId],
    );
  } catch {
    // A counter for a notice is never worth failing a message.
    rows = [];
  }
  return new Map(
    rows.map((row) => [
      String(row.channel_id ?? ''),
      {
        level: String(row.level),
        expiresAt: row.expires_at == null ? null : Number(row.expires_at),
      },
    ]),
  );
}

function active(entry, at) {
  return Boolean(entry) && (entry.expiresAt == null || entry.expiresAt > at);
}

/** The level for one channel, with the server row as the fallback. */
export async function notificationLevel(userId, guildId, channelId) {
  if (!userId || !guildId) return 'all';
  const key = `${userId}:${guildId}`;
  let entry = cache.get(key);
  if (!entry || Date.now() - entry.at > TTL_MS) {
    entry = { at: Date.now(), levels: await readLevels(userId, guildId) };
    if (cache.size >= MAX_ENTRIES) cache.clear();
    cache.set(key, entry);
  }
  const at = Date.now();
  const channel = entry.levels.get(String(channelId ?? ''));
  if (active(channel, at)) return channel.level;
  const server = entry.levels.get('');
  if (active(server, at)) return server.level;
  return 'all';
}
