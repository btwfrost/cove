// Only Giphy's picture hosts load directly in a message. Any other .gif link
// stays a normal clickable link, so a message cannot load an attacker's host
// and leak every viewer's IP address.
const GIF_HOSTS = new Set([
  'media.giphy.com',
  'media0.giphy.com',
  'media1.giphy.com',
  'media2.giphy.com',
  'media3.giphy.com',
  'media4.giphy.com',
  'i.giphy.com',
]);

/**
 * A message that is only an https Giphy link to a .gif plays in place.
 */
export function gifLink(content: string): string | null {
  const text = content.trim();
  if (!/^https:\/\/\S+$/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!GIF_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (!/\.gif$/i.test(url.pathname)) return null;
  if (/["'<>]/.test(url.href)) return null;
  return url.href;
}
