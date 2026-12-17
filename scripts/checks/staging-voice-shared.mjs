// Shared HTTP, redaction, CLI and staging config helpers for the staging checks.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(metaUrl);
}

export function requireConfirm(name, value, message) {
  if (process.env[name] !== value) {
    console.error(message);
    process.exit(1);
  }
}

export async function request(base, pathname, options = {}) {
  return fetch(`${base}${pathname}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
    ...options,
  });
}

export async function apiCall(base, method, route, { body, cookie, timeoutMs = 15000 } = {}) {
  const res = await request(base, route, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      origin: base,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const cookieHeader = (res.headers.getSetCookie?.() ?? [])
    .map((value) => value.split(';')[0])
    .join('; ');
  return { status: res.status, data, cookie: cookieHeader };
}

export function redact(text, values = []) {
  let out = String(text);
  for (const value of values) {
    if (value) out = out.split(value).join('[redacted]');
  }
  return out;
}

export function parseJsonLine(text, message) {
  const line = String(text).trim().split(/\r?\n/).filter(Boolean).at(-1);
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(message);
  }
}

export async function assertStagingConfig(base) {
  const config = await apiCall(base, 'GET', '/api/config');
  if (config.status !== 200 || config.data?.siteOrigin !== base) {
    throw new Error('Staging config does not match cove-staging-voice.fly.dev.');
  }
  if (config.data?.turnstileSiteKey) throw new Error('Staging has Turnstile enabled; this command needs it off.');
  if (config.data?.emailSignup) throw new Error('Staging has email sign-up enabled; this command needs it off.');
  return config.data;
}
