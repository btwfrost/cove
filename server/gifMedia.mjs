// A picked GIF arrives as a web address from Giphy. The server fetches the
// picture once and stores the bytes, so the message holds a picture and never
// a link. Only Giphy hosts are allowed, so this cannot be pointed at any other
// machine.
import crypto from 'node:crypto';
import { saveMedia } from './mediaStore.mjs';
import { fetchGif } from './gifFetch.mjs';

/**
 * Fetches the picture and stores it as media for this user.
 * Returns { ok: true, id, mime } or { ok: false, status, error }.
 */
export async function saveGif(gifUrl, ownerId) {
  const fetched = await fetchGif(gifUrl);
  if (!fetched.ok) return fetched;

  const id = crypto.randomUUID();
  await saveMedia({
    id,
    ownerId,
    kind: 'message',
    mime: fetched.mime,
    bytes: fetched.bytes,
    createdAt: Date.now(),
  });
  return { ok: true, id, mime: fetched.mime };
}
