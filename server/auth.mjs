import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { one, pickColor, run, tx } from './db.mjs';
import { sendToUser } from './hub.mjs';
import { customStatusOf } from './customStatus.mjs';
import { suspensionActive } from './suspension.mjs';

export const COOKIE_NAME = 'cove_session';
const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const BCRYPT_ROUNDS = 12;

const PREHASH_PREFIX = 'sha256$';

/** A real hash used to spend the same time on unknown usernames. */
export const DUMMY_HASH = `${PREHASH_PREFIX}${bcrypt.hashSync(
  crypto.createHash('sha256').update('cove-timing-equaliser').digest('base64'),
  BCRYPT_ROUNDS,
)}`;

// bcrypt silently cuts at 72 bytes. Hashing the password with SHA-256 first
// gives every byte a say, so two long passwords cannot share a first 72 bytes.
function preparePassword(plain) {
  return crypto.createHash('sha256').update(String(plain), 'utf8').digest('base64');
}

export function hashPassword(plain) {
  return `${PREHASH_PREFIX}${bcrypt.hashSync(preparePassword(plain), BCRYPT_ROUNDS)}`;
}

export function verifyPassword(plain, hash) {
  try {
    // The prefix marks a new pre-hashed row. An older row has none, so it is
    // compared the old way and keeps working until a reset replaces it.
    if (String(hash).startsWith(PREHASH_PREFIX)) {
      return bcrypt.compareSync(preparePassword(plain), String(hash).slice(PREHASH_PREFIX.length));
    }
    return bcrypt.compareSync(plain, hash);
  } catch {
    return false;
  }
}

/** A recovery code that another request already consumed, or one that never existed. */
export class InvalidRecoveryCodeError extends Error {
  constructor() {
    super('invalid recovery code');
    this.name = 'InvalidRecoveryCodeError';
  }
}

/**
 * Changes a password and removes every saved session in one transaction.
 * `keepSessionToken` is for a signed-in change: that browser stays, the rest
 * go. A recovery has no token, so every saved session goes. Two-factor is
 * left alone unless a recovery explicitly clears it.
 *
 * `consumeRecoveryCodeHash` makes the recovery code single-use even when two
 * requests arrive together: the delete and the password update share one
 * transaction, so only one request can delete the row and commit.
 */
export async function changePasswordAndRevoke(
  userId,
  password,
  {
    keepSessionToken = null,
    clearTwoFactor = false,
    clearRecoveryCodes = false,
    consumeRecoveryCodeHash = null,
  } = {},
) {
  const nextHash = hashPassword(password);
  await tx(async (client) => {
    if (consumeRecoveryCodeHash) {
      const consumed = await client.query(
        `DELETE FROM account_recovery_codes
          WHERE user_id = $1 AND code_hash = $2
          RETURNING 1`,
        [userId, consumeRecoveryCodeHash],
      );
      if (consumed.rowCount !== 1) throw new InvalidRecoveryCodeError();
    }
    if (clearTwoFactor) {
      await client.query(
        `UPDATE users
            SET password_hash = $1, totp_secret = NULL, totp_enabled = FALSE, recovery_codes = NULL
          WHERE id = $2`,
        [nextHash, userId],
      );
    } else {
      await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [nextHash, userId]);
    }
    if (keepSessionToken) {
      await client.query('DELETE FROM sessions WHERE user_id = $1 AND token <> $2', [
        userId,
        keepSessionToken,
      ]);
    } else {
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    }
    await client.query('DELETE FROM login_challenges WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM password_resets WHERE user_id = $1', [userId]);
    if (clearRecoveryCodes) {
      // The table arrives with the account-recovery release. An operator can
      // run the recovery command before that release has booted once, so skip
      // the delete instead of aborting the whole password change.
      const table = await client.query(
        "SELECT to_regclass('account_recovery_codes') AS name",
      );
      if (table.rows[0]?.name) {
        await client.query('DELETE FROM account_recovery_codes WHERE user_id = $1', [userId]);
      }
    }
  });
}

/** A short, readable device name from the browser agent. No address is kept. */
export function deviceLabel(request) {
  const ua = String(request?.headers?.['user-agent'] ?? '');
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /CoveDesktop|Electron/i.test(ua)
      ? 'Cove app'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const system = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'device';
  return `${browser} on ${system}`.slice(0, 60);
}

export async function createSession(userId, meta = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const at = Date.now();
  const device = String(meta.device ?? '').slice(0, 60) || 'Unknown device';
  await run(
    'INSERT INTO sessions (token, user_id, created_at, device, last_seen_at) VALUES ($1, $2, $3, $4, $5)',
    [token, userId, at, device, at],
  );
  await run(
    'INSERT INTO login_events (id, user_id, device, created_at) VALUES ($1, $2, $3, $4)',
    [crypto.randomUUID(), userId, device, at],
  );
  void run('DELETE FROM login_events WHERE user_id = $1 AND created_at < $2', [
    userId,
    at - 30 * 24 * 60 * 60_000,
  ]).catch(() => undefined);
  // People already signed in on another device get a live notice.
  sendToUser(userId, { type: 'security:alert', device, at });
  return token;
}

export async function destroySession(token) {
  if (!token) return;
  await run('DELETE FROM sessions WHERE token = $1', [token]);
}

export async function purgeSessions() {
  try {
    await run('DELETE FROM sessions WHERE created_at < $1', [Date.now() - SESSION_MS]);
  } catch {
    /* the table may not exist yet on a fresh boot */
  }
}

const sessionTouched = new Map();
const TOKEN_SHAPE = /^[A-Za-z0-9._~-]{1,200}$/;

export function readToken(req) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === COOKIE_NAME) {
      // A broken cookie value must read as "signed out", never throw. A throw
      // here used to stop the whole server for anyone who sent `%`.
      try {
        const token = decodeURIComponent(part.slice(idx + 1).trim());
        // A session token is a random string. Anything else is junk, and a
        // control byte would reach Postgres as an invalid UTF-8 value.
        return TOKEN_SHAPE.test(token) ? token : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function userByToken(token) {
  if (!token) return null;
  const row = await one(
    `SELECT u.id, u.username, u.display_name, u.avatar_color, u.status, u.tag,
            u.accent, u.bio, u.custom_status_text, u.custom_status_emoji,
            u.totp_enabled, u.avatar_media_id, u.banner_media_id,
            u.background_media_id,
            u.email, u.plan, u.plan_renews_at, u.stripe_customer_id, u.stripe_subscription_id,
            u.onboarding_dismissed_at,
            u.suspended_at, u.suspended_until, u.suspension_reason
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.created_at > $2`,
    [token, Date.now() - SESSION_MS],
  );
  if (!row || suspensionActive(row)) return null;
  // Touch the session at most once a minute, so the device list has a useful
  // last-active time without a write on every request.
  const at = Date.now();
  if (at - (sessionTouched.get(token) ?? 0) > 60_000) {
    sessionTouched.set(token, at);
    if (sessionTouched.size > 5000) sessionTouched.clear();
    void run('UPDATE sessions SET last_seen_at = $1 WHERE token = $2', [at, token]).catch(
      () => undefined,
    );
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color,
    status: row.status,
    tag: row.tag,
    accent: row.accent ?? null,
    bio: row.bio ?? null,
    customStatus: customStatusOf(row.custom_status_text, row.custom_status_emoji),
    avatarUrl: row.avatar_media_id ? `/api/media/${row.avatar_media_id}` : null,
    bannerUrl: row.banner_media_id ? `/api/media/${row.banner_media_id}` : null,
    backgroundUrl: row.background_media_id ? `/api/media/${row.background_media_id}` : null,
    twoFactorEnabled: Boolean(row.totp_enabled),
    email: row.email ?? null,
    plan: row.plan ?? 'free',
    planRenewsAt: row.plan_renews_at ? Number(row.plan_renews_at) : null,
    stripeCustomerId: row.stripe_customer_id ?? null,
    stripeSubscriptionId: row.stripe_subscription_id ?? null,
    onboardingDismissed: Boolean(row.onboarding_dismissed_at),
  };
}

export function setSessionCookie(req, res, token) {
  // req.secure honours X-Forwarded-Proto when trust proxy is enabled.
  const secure = req.secure;
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_DAYS * 24 * 60 * 60}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res, req = null) {
  const secure = req?.secure ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
  );
}

export async function createUser({ username, displayName, password, email = null }) {
  const id = crypto.randomUUID();
  const color = pickColor(username);
  const tag = String(Math.floor(1000 + Math.random() * 9000));
  await run(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at, email, email_verified)
     VALUES ($1, $2, $3, $4, $5, $6, 'online', $7, $8, FALSE)`,
    [id, username, displayName, hashPassword(password), color, tag, Date.now(), email],
  );
  return { id, username, displayName, avatarColor: color, tag, status: 'online', email };
}

export async function requireAuth(req, res, next) {
  const token = readToken(req);
  const user = await userByToken(token).catch(() => null);
  if (!user) {
    res.status(401).json({ error: 'You are signed out.' });
    return;
  }
  req.user = user;
  req.sessionToken = token;
  next();
}
