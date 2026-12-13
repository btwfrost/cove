/**
 * Neon's pooler keeps a server-side backend open after the app releases its
 * client. That idle backend keeps the free compute awake. This helper changes
 * only the hostname, never a password or a query value.
 */
export function directNeonUrl(configured, usePooler = false) {
  const raw = String(configured ?? '').trim();
  if (!raw || usePooler) return raw;

  try {
    const url = new URL(raw);
    if (!/\.neon\.tech$/i.test(url.hostname) || !url.hostname.includes('-pooler.')) {
      return raw;
    }
    url.hostname = url.hostname.replace('-pooler.', '.');
    return url.toString();
  } catch {
    return raw;
  }
}
