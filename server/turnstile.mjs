/**
 * Cloudflare Turnstile bot check.
 *
 * Off unless TURNSTILE_SECRET_KEY is set. The browser gets the site key from
 * /api/config, solves the widget, and posts the token with sign-up or sign-in.
 */

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function turnstileEnabled(env = process.env) {
  return Boolean(String(env.TURNSTILE_SECRET_KEY ?? '').trim());
}

export function turnstileSiteKey(env = process.env) {
  return String(env.TURNSTILE_SITE_KEY ?? '').trim();
}

/**
 * The verify URL may only be overridden outside production, which keeps the
 * test stub from ever replacing Cloudflare's real endpoint on a live site.
 */
function verifyUrl(env) {
  const override = String(env.TURNSTILE_VERIFY_URL ?? '').trim();
  if (override && env.NODE_ENV !== 'production') return override;
  return VERIFY_URL;
}

export async function verifyTurnstile(token, remoteIp, env = process.env, fetchImpl = fetch) {
  if (!turnstileEnabled(env)) return { ok: true, skipped: true };
  if (!token || typeof token !== 'string' || token.length > 4096) {
    return { ok: false, reason: 'missing-token' };
  }

  const body = new URLSearchParams();
  body.set('secret', String(env.TURNSTILE_SECRET_KEY).trim());
  body.set('response', token);
  if (remoteIp) body.set('remoteip', remoteIp);

  try {
    const response = await fetchImpl(verifyUrl(env), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return { ok: false, reason: `http-${response.status}` };
    const data = await response.json();
    if (data?.success) return { ok: true };
    return {
      ok: false,
      reason: Array.isArray(data?.['error-codes']) ? data['error-codes'].join(',') : 'rejected',
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'verify-failed' };
  }
}
