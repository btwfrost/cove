// SFU join tokens (LiveKit-compatible JWT, HS256). No external dependency:
// a token is three base64url parts signed with the SFU API secret.
import crypto from 'node:crypto';

export const SFU_TOKEN_TTL_SECONDS = 2 * 60 * 60;
export const SFU_MAX_STAGE_SPEAKERS = 8;
export const SFU_WEBHOOK_TOLERANCE_SECONDS = 10;

function regionSuffix(region) {
  const text = String(region ?? '').trim().toUpperCase();
  return /^[A-Z0-9_-]{1,24}$/.test(text) ? text : '';
}

/**
 * Reads the SFU settings from the environment. Disabled when incomplete.
 * A Fly region can have its own `SFU_URL_<REGION>`, `SFU_API_KEY_<REGION>`
 * and `SFU_API_SECRET_<REGION>`; missing regional values fall back to the
 * shared names. The region defaults to `FLY_REGION`.
 */
export function sfuConfig(env = process.env, region = env.FLY_REGION) {
  const suffix = regionSuffix(region);
  const pick = (name) => {
    if (suffix) {
      const scoped = String(env[`${name}_${suffix}`] ?? '').trim();
      if (scoped) return scoped;
    }
    return String(env[name] ?? '').trim();
  };
  const url = pick('SFU_URL').replace(/\/+$/, '');
  const apiKey = pick('SFU_API_KEY');
  const apiSecret = pick('SFU_API_SECRET');
  if (!url || !apiKey || apiSecret.length < 16) return { enabled: false };
  return { enabled: true, url, apiKey, apiSecret };
}

/** Every enabled SFU configuration (shared plus each regional entry). */
export function sfuConfigs(env = process.env) {
  const out = [];
  const seen = new Set();
  const add = (config) => {
    if (!config?.enabled) return;
    const key = `${config.url}\u0000${config.apiKey}\u0000${config.apiSecret}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(config);
  };
  add(sfuConfig(env, ''));
  for (const name of Object.keys(env)) {
    const match = /^SFU_(?:URL|API_KEY|API_SECRET)_([A-Za-z0-9_-]{1,24})$/.exec(name);
    if (match) add(sfuConfig(env, match[1]));
  }
  return out;
}

/** DM, group and hangout calls use the SFU only when `SFU_DM=1`. */
export function sfuDmEnabled(env = process.env) {
  return String(env.SFU_DM ?? '').trim() === '1';
}

/** Short-lived LiveKit server API token for room admin or room delete. */
export function sfuAdminToken({ apiKey, apiSecret }, grant, now = Date.now(), ttlSeconds = 600) {
  const issuedAt = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: apiKey,
      nbf: issuedAt - 5,
      iat: issuedAt,
      exp: issuedAt + Math.max(30, Math.min(Number(ttlSeconds) || 600, 3600)),
      video: grant,
    }),
  );
  const data = `${header}.${payload}`;
  return `${data}.${sign(data, apiSecret)}`;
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

/**
 * Verifies a LiveKit webhook request. LiveKit sends a bare or Bearer-prefixed
 * JWT in Authorization, signed HS256 with the API secret. The token carries
 * `iss` = API key, an expiry, and `sha256` = standard base64 SHA-256 of the
 * raw request body. Returns the verified claims, or null.
 */
export function verifySfuWebhook(
  rawBody,
  authorization,
  config = sfuConfig(),
  now = Date.now(),
) {
  if (!config?.enabled) return null;
  let token = String(authorization ?? '').trim();
  if (/^Bearer\s+/i.test(token)) token = token.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256') return null;
  const expected = sign(`${parts[0]}.${parts[1]}`, config.apiSecret);
  const actualBytes = Buffer.from(parts[2]);
  const expectedBytes = Buffer.from(expected);
  if (
    actualBytes.length !== expectedBytes.length ||
    !crypto.timingSafeEqual(actualBytes, expectedBytes)
  ) {
    return null;
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object') return null;
  if (claims.iss !== config.apiKey) return null;
  const nowSeconds = Math.floor(now / 1000);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return null;
  if (claims.exp + SFU_WEBHOOK_TOLERANCE_SECONDS < nowSeconds) return null;
  if (
    typeof claims.nbf === 'number' &&
    claims.nbf > nowSeconds + SFU_WEBHOOK_TOLERANCE_SECONDS
  ) {
    return null;
  }
  if (typeof claims.sha256 !== 'string' || !claims.sha256) return null;
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''));
  const expectedHash = crypto.createHash('sha256').update(raw).digest('base64');
  const claimedHash = Buffer.from(claims.sha256);
  const expectedHashBytes = Buffer.from(expectedHash);
  if (
    claimedHash.length !== expectedHashBytes.length ||
    !crypto.timingSafeEqual(claimedHash, expectedHashBytes)
  ) {
    return null;
  }
  return claims;
}
