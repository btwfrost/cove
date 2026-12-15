// Pure rules for Giphy pictures: which web addresses are allowed, which
// rendition fits the size cap, and which smaller Giphy files a large link can
// fall back to. No network or database calls live here, so the checks can test
// the rules without a running app.

export const MAX_GIF_BYTES = 10 * 1024 * 1024;

const HOSTS = new Set([
  'media.giphy.com',
  'media0.giphy.com',
  'media1.giphy.com',
  'media2.giphy.com',
  'media3.giphy.com',
  'media4.giphy.com',
  'i.giphy.com',
]);

/** True when the address is an https picture on a Giphy host. */
export function isGifUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (!HOSTS.has(url.hostname.toLowerCase())) return false;
  if (!/\.(gif|webp|png|jpe?g)$/i.test(url.pathname)) return false;
  if (/[\s"'<>]/.test(url.href)) return false;
  return true;
}

/** The Giphy id in a media link, so a smaller rendition can be tried. */
function giphyId(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    return '';
  }
  if (!HOSTS.has(url.hostname.toLowerCase())) return '';
  const parts = url.pathname.split('/').filter(Boolean);
  const mediaAt = parts.indexOf('media');
  if (mediaAt >= 0) {
    const id = parts.slice(mediaAt + 1).find((part) => /^[A-Za-z0-9]{6,}$/.test(part));
    if (id) return id;
  }
  const stem = (parts[parts.length - 1] ?? '').replace(/\.[a-z0-9]+$/i, '');
  return /^[A-Za-z0-9]{6,}$/.test(stem) ? stem : '';
}

/**
 * The highest quality Giphy rendition of this GIF that fits under the cap.
 * Giphy lists each rendition with its byte size, so an oversized "original"
 * is skipped for a smaller file before the picker sends the address.
 */
export function pickGifUrl(images) {
  const keys = [
    'original',
    'downsized_large',
    'downsized_medium',
    'downsized',
    'fixed_height',
    'fixed_width',
  ];
  let fallback = '';
  for (const key of keys) {
    const rendition = images?.[key];
    const url = String(rendition?.url ?? '');
    if (!isGifUrl(url)) continue;
    if (!fallback) fallback = url;
    const size = Number(rendition?.size);
    if (!Number.isFinite(size) || size <= 0 || size <= MAX_GIF_BYTES) return url;
  }
  return fallback;
}

/** The picked link first, then smaller Giphy files for the same GIF. */
export function gifCandidates(rawUrl) {
  const url = String(rawUrl ?? '').trim();
  if (!isGifUrl(url)) return [];
  const candidates = [url];
  const id = giphyId(url);
  if (id) {
    for (const file of [
      'giphy-downsized-large.gif',
      'giphy-downsized-medium.gif',
      'giphy-downsized.gif',
    ]) {
      const fallback = `https://media.giphy.com/media/${id}/${file}`;
      if (!candidates.includes(fallback)) candidates.push(fallback);
    }
  }
  return candidates;
}
