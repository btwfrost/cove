// Bots: a user that acts with a token instead of a password.
//
// The plain token is shown once, when it is made or rotated. Only its SHA-256
// hash is stored, so a database read cannot be used to act as a bot.
import crypto from 'node:crypto';
import { one } from './db.mjs';
import { mediaUrl } from './public.mjs';
import { suspensionActive } from './suspension.mjs';
import { normalizeIntents } from './botIntents.mjs';

export const BOT_TOKEN_PREFIX = 'cove_';
const TOKEN_SHAPE = /^cove_[A-Za-z0-9_-]{30,}$/;

export function newBotToken() {
  return `${BOT_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashBotToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function newClientSecret() {
  return `cove_cs_${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashClientSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

export function newOAuthAccessToken() {
  return `cove_oa_${crypto.randomBytes(32).toString('base64url')}`;
}

/** The stored gateway intent mask for a bot row. */
export function botIntents(row) {
  return normalizeIntents(row?.intents);
}

/** The bot row and its user row for a good Bearer token, or null. */
export async function botFromRequest(req) {
  const header = String(req.headers.authorization ?? '');
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match || !TOKEN_SHAPE.test(match[1])) return null;
  const tokenHash = hashBotToken(match[1]);
  const row = await one(
    `SELECT u.*, b.owner_id, b.last_used_at, b.scopes, b.intents,
            COALESCE(t.scopes, b.scopes) AS token_scopes,
            owner.suspended_at AS owner_suspended_at,
            owner.suspended_until AS owner_suspended_until
       FROM bots b
       JOIN users u ON u.id = b.user_id
       JOIN users owner ON owner.id = b.owner_id
       LEFT JOIN bot_oauth_tokens t
         ON t.bot_id = b.user_id AND t.token_hash = $1 AND t.expires_at > $2
      WHERE (b.token_hash = $1 OR t.token_hash IS NOT NULL) AND u.is_bot = TRUE`,
    [tokenHash, Date.now()],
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

/** True while a bot token or OAuth token is still current and active. */
export async function botCredentialValid(tokenHash, now = Date.now()) {
  const hash = String(tokenHash ?? '');
  if (!/^[0-9a-f]{64}$/.test(hash)) return false;
  const row = await one(
    `SELECT u.suspended_at, u.suspended_until,
            owner.suspended_at AS owner_suspended_at,
            owner.suspended_until AS owner_suspended_until
       FROM bots b
       JOIN users u ON u.id = b.user_id
       JOIN users owner ON owner.id = b.owner_id
       LEFT JOIN bot_oauth_tokens t
         ON t.bot_id = b.user_id AND t.token_hash = $1 AND t.expires_at > $2
      WHERE (b.token_hash = $1 OR t.token_hash IS NOT NULL) AND u.is_bot = TRUE
      LIMIT 1`,
    [hash, now],
  );
  if (!row) return false;
  if (suspensionActive(row)) return false;
  return !suspensionActive({
    suspended_at: row.owner_suspended_at,
    suspended_until: row.owner_suspended_until,
  });
}

/** The scopes a bot has. Old rows without the column value get both. */
export function botScopes(row) {
  const list = String(row?.token_scopes ?? row?.scopes ?? 'read,write')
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
    intents: botIntents(row),
  };
}
