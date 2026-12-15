// Public identity for this instance.
//
// The official service uses the defaults below. A self-hosted copy sets
// SITE_ORIGIN, SUPPORT_EMAIL and OPERATOR_NAME, so its pages, emails and share
// cards do not point people at the official operator.
export const SITE_ORIGIN = String(process.env.SITE_ORIGIN ?? '').trim().replace(/\/+$/, '');
export const PUBLIC_ORIGIN = SITE_ORIGIN || 'https://covevoice.com';
// The same address without the scheme, for copy that names the service.
export const PUBLIC_HOST = (() => {
  try {
    return new URL(PUBLIC_ORIGIN).host;
  } catch {
    return PUBLIC_ORIGIN;
  }
})();

function defaultSupportEmail() {
  try {
    return `support@${new URL(PUBLIC_ORIGIN).hostname}`;
  } catch {
    return 'support@covevoice.com';
  }
}

export const SUPPORT_EMAIL = String(
  process.env.SUPPORT_EMAIL || defaultSupportEmail(),
).trim();
export const OPERATOR_NAME = String(process.env.OPERATOR_NAME || 'the operator').trim();

// The public Umami tag requested for the official service. A self-hosted copy
// does not send its page views to the official account: it stays off unless the
// copy runs on covevoice.com or sets COVE_ANALYTICS=on.
export const ANALYTICS_TAG =
  '<script defer src="https://stats.pastesite.com/script.js" data-website-id="071867d9-8de3-4ec1-8593-5a9db9e37913"></script>';

export function analyticsEnabled() {
  const flag = String(process.env.COVE_ANALYTICS ?? '').trim().toLowerCase();
  if (['on', '1', 'true', 'yes'].includes(flag)) return true;
  if (['off', '0', 'false', 'no'].includes(flag)) return false;
  try {
    const host = new URL(PUBLIC_ORIGIN).hostname.toLowerCase();
    return host === 'covevoice.com' || host === 'www.covevoice.com';
  } catch {
    return false;
  }
}

export function analyticsScriptTag() {
  return analyticsEnabled() ? ANALYTICS_TAG : '';
}
