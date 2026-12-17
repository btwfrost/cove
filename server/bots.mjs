// Bots: a user that acts with a token instead of a password.
//
// The plain token is shown once, when it is made or rotated. Only its SHA-256
// hash is stored, so a database read cannot be used to act as a bot.
import crypto from 'node:crypto';
import { one } from './db.mjs';
import { mediaUrl } from './public.mjs';
import { suspensionActive } from './suspension.mjs';

export const BOT_TOKEN_PREFIX = 'cove_';
const TOKEN_SHAPE = /^cove_[A-Za-z0-9_-]{30,}$/;

export function newBotToken() {
  return `${BOT_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashBotToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** The bot row and its user row for a good Bearer token, or null. */
export async function botFromRequest(req) {
  const header = String(req.headers.authorization ?? '');
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match || !TOKEN_SHAPE.test(match[1])) return null;
  const row = await one(
    `SELECT u.*, b.owner_id, b.last_used_at, b.scopes,
            owner.suspended_at AS owner_suspended_at,
            owner.suspended_until AS owner_suspended_until
       FROM bots b
       JOIN users u ON u.id = b.user_id
       JOIN users owner ON owner.id = b.owner_id
      WHERE b.token_hash = $1 AND u.is_bot = TRUE`,
    [hashBotToken(match[1])],
  );
  if (!row) return null;
  if (suspensionActive(row)) return null;
  if (
    suspensionActive({
      suspended_at: row.owner_suspended_at,
      suspended_until: row.owner_suspended_until,
    })
  ) {
    return null;
  }
  return row;
}

/** The scopes a bot has. Old rows without the column value get both. */
export function botScopes(row) {
  const list = String(row?.scopes ?? 'read,write')
    .split(',')
    .map((one) => one.trim())
    .filter((one) => one === 'read' || one === 'write');
  return list.length ? list : ['read', 'write'];
}

export function botPayload(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color,
    avatarUrl: mediaUrl(row.avatar_media_id),
    bannerUrl: mediaUrl(row.banner_media_id),
    bio: row.bio ?? null,
    status: row.status === 'invisible' ? 'online' : (row.status ?? 'online'),
    tag: row.tag,
    isBot: true,
    scopes: botScopes(row),
  };
}
