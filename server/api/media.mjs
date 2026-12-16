// Media type checks and media ownership helpers.
import { all, one } from '../db.mjs';

/** The real image type from the first bytes, or null. SVG is never accepted. */
export function imageMime(buffer) {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  const head = buffer.subarray(0, 6).toString('latin1');
  if (head === 'GIF89a' || head === 'GIF87a') return 'image/gif';
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** The real video type from the first bytes, or null. The name means nothing. */
export function videoMime(buffer) {
  if (buffer.length > 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    return 'video/mp4';
  }
  if (buffer.length > 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'video/webm';
  }
  return null;
}

/** The stored type, name and size for a set of uploads, so a row can say what it holds. */
export async function mediaTypes(ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  if (!wanted.length) return map;
  const rows = await all('SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])', [wanted]);
  for (const row of rows) map.set(row.id, row);
  return map;
}

/** True when the image belongs to this account. */
export async function ownsMedia(mediaId, userId) {
  const row = await one('SELECT 1 AS ok FROM media WHERE id = $1 AND owner_id = $2', [mediaId, userId]);
  return Boolean(row);
}
