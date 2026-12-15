export {
  ANALYTICS_ORIGIN,
  ANALYTICS_TAG,
  analyticsEnabled,
  analyticsScriptTag,
} from '../shared/analytics.js';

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
