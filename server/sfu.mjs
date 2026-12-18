// SFU join tokens (LiveKit-compatible JWT, HS256). No external dependency:
// a token is three base64url parts signed with the SFU API secret.
import crypto from 'node:crypto';

export const SFU_TOKEN_TTL_SECONDS = 2 * 60 * 60;
export const SFU_MAX_STAGE_SPEAKERS = 8;

/** Reads the SFU settings from the environment. Disabled when incomplete. */
export function sfuConfig(env = process.env) {
  const url = String(env.SFU_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = String(env.SFU_API_KEY ?? '').trim();
  const apiSecret = String(env.SFU_API_SECRET ?? '').trim();
  if (!url || !apiKey || apiSecret.length < 16) return { enabled: false };
  return { enabled: true, url, apiKey, apiSecret };
}

/**
 * Who may publish to the SFU. Voice rooms always allow it. Stage seats are
 * owned by the stage admission and moderator controls: only someone already
 * seated as a speaker gets canPublish, and never above the speaker cap. The
 * token endpoint re-reads the live seats on every mint, so a moved listener
 * cannot mint a publishing token and a race cannot add extra speakers.
 */
export function sfuPublishPolicy({
  channelType,
  seats = [],
  userId,
  maxSpeakers = SFU_MAX_STAGE_SPEAKERS,
}) {
  if (channelType === 'voice') return true;
  if (channelType !== 'stage') return false;
  const speakers = seats.filter((entry) => entry.stageRole === 'speaker');
  return speakers.length <= maxSpeakers && speakers.some((entry) => entry.userId === userId);
}

function b64url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function sign(data, secret) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

/**
 * Mints a LiveKit join token. The caller has already checked access; this
 * function only turns the grant into a signed, short-lived token.
 */
export function mintSfuToken({
  userId,
  displayName,
  room,
  canPublish,
  metadata = {},
  now = Date.now(),
  ttlSeconds = SFU_TOKEN_TTL_SECONDS,
  config = sfuConfig(),
}) {
  if (!config?.enabled) return null;
  const issuedAt = Math.floor(now / 1000);
  const expiresAt = issuedAt + Math.max(30, Math.min(Number(ttlSeconds) || SFU_TOKEN_TTL_SECONDS, 24 * 3600));
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    iss: config.apiKey,
    sub: String(userId),
    name: String(displayName ?? userId),
    nbf: issuedAt - 5,
    iat: issuedAt,
    exp: expiresAt,
    metadata: JSON.stringify(metadata),
    video: {
      room: String(room),
      roomJoin: true,
      canPublish: Boolean(canPublish),
      canSubscribe: true,
      canPublishData: false,
    },
  };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const data = `${head}.${body}`;
  return {
    token: `${data}.${sign(data, config.apiSecret)}`,
    room: payload.video.room,
    expiresAt: expiresAt * 1000,
    canPublish: Boolean(canPublish),
    url: config.url,
  };
}

/** Checks a token signature and expiry. Used by tests and tooling. */
export function verifySfuToken(token, secret, now = Date.now()) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) return null;
  const [head, body, signature] = parts;
  const expected = sign(`${head}.${body}`, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || payload.exp * 1000 <= now) return null;
  return payload;
}
