import ANALYTICS from './analytics.json' with { type: 'json' };

export const ANALYTICS_ORIGIN = new URL(ANALYTICS.scriptUrl).origin;
export const ANALYTICS_TAG = `<script defer src="${ANALYTICS.scriptUrl}" data-website-id="${ANALYTICS.websiteId}"></script>`;

/** The official host gets the counter; other hosts stay off unless enabled. */
export function analyticsEnabled(env = process.env) {
  const flag = String(env?.COVE_ANALYTICS ?? '').trim().toLowerCase();
  if (['on', '1', 'true', 'yes'].includes(flag)) return true;
  if (['off', '0', 'false', 'no'].includes(flag)) return false;
  const origin = String(env?.SITE_ORIGIN ?? '').trim().replace(/\/+$/, '') || 'https://covevoice.com';
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === 'covevoice.com' || host === 'www.covevoice.com';
  } catch {
    return false;
  }
}

export function analyticsScriptTag(env = process.env) {
  return analyticsEnabled(env) ? ANALYTICS_TAG : '';
}
