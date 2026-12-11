// A picked GIF arrives as a web address from Giphy. The server fetches the
// picture once and stores the bytes, so the message holds a picture and never
// a link. Only Giphy hosts are allowed, so this cannot be pointed at any other
// machine.
import crypto from 'node:crypto';
import { run } from './db.mjs';

const MAX_GIF_BYTES = 8 * 1024 * 1024;
const HOSTS = new Set([
  'media.giphy.com',
  'media0.giphy.com',
  'media1.giphy.com',
  'media2.giphy.com',
  'media3.giphy.com',
  'media4.giphy.com',
  'i.giphy.com',
]);
const TYPES = new Set(['image/gif', 'image/webp', 'image/png', 'image/jpeg']);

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

/**
 * Fetches the picture and stores it as media for this user.
 * Returns { ok: true, id, mime } or { ok: false, status, error }.
 */
export async function saveGif(gifUrl, ownerId) {
  if (!isGifUrl(gifUrl)) {
    return { ok: false, status: 400, error: 'That GIF address is not allowed.' };
  }
  let answer;
  try {
    answer = await fetch(gifUrl, {
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
      headers: { accept: 'image/gif,image/webp,image/png,image/jpeg' },
    });
  } catch {
    return { ok: false, status: 400, error: 'That GIF could not be fetched.' };
  }
  if (!answer.ok) return { ok: false, status: 400, error: 'That GIF could not be fetched.' };

  const mime = String(answer.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!TYPES.has(mime)) return { ok: false, status: 400, error: 'That address is not a picture.' };

  const stated = Number(answer.headers.get('content-length') ?? 0);
  if (stated > MAX_GIF_BYTES) return { ok: false, status: 400, error: 'That GIF is too large.' };

  let bytes;
  try {
    bytes = Buffer.from(await answer.arrayBuffer());
  } catch {
    return { ok: false, status: 400, error: 'That GIF could not be fetched.' };
  }
  if (bytes.length === 0) return { ok: false, status: 400, error: 'That GIF was empty.' };
  if (bytes.length > MAX_GIF_BYTES) return { ok: false, status: 400, error: 'That GIF is too large.' };

  const id = crypto.randomUUID();
  await run(
    'INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, ownerId, 'message', mime, bytes, bytes.length, Date.now()],
  );
  return { ok: true, id, mime };
}
