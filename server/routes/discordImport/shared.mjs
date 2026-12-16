/**
 * Shared constants and helpers for the Discord structure import.
 */

const DISCORD_API = String(process.env.DISCORD_API_BASE || 'https://discord.com/api/v10').replace(
  /\/$/,
  '',
);
// The picture host is separate from the API. A test points both at a local
// server; a deployment keeps Discord's own CDN.
export const DISCORD_MEDIA = String(
  process.env.DISCORD_MEDIA_BASE || 'https://cdn.discordapp.com',
).replace(/\/$/, '');
export const MAX_ROLES = 20;
export const MAX_EMOJIS = 50;
const EMOJI_NAME = /^[a-z0-9_]{2,24}$/;
const EMOJI_PATH = /^\/emojis\/\d{17,20}\.(png|gif)$/;

/** The URL is built here, never taken from Discord, and must point at one emoji. */
export function emojiUrl(id, animated) {
  return `${DISCORD_MEDIA}/emojis/${id}.${animated ? 'gif' : 'png'}?size=64`;
}

export function validEmojiUrl(value) {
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

export function hexColor(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) return '#9aa4b2';
  return `#${number.toString(16).padStart(6, '0').slice(-6)}`;
}

export async function discordGet(path, token) {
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

export function validGuildId(value) {
  return /^\d{17,20}$/.test(String(value ?? ''));
}

export function validToken(value) {
  return /^[A-Za-z0-9._-]{20,200}$/.test(String(value ?? ''));
}

/** Discord emoji names allow dots and spaces; Cove names use underscores. */
export function cleanEmojiName(value) {
  const name = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24);
  return EMOJI_NAME.test(name) ? name : null;
}
