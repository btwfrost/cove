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

/** The real audio type from the first bytes, or null. The name means nothing. */
export function audioMime(buffer) {
  if (buffer.length > 3 && buffer.subarray(0, 3).toString('latin1') === 'ID3') {
    return 'audio/mpeg';
  }
  if (buffer.length > 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  if (buffer.length > 4 && buffer.subarray(0, 4).toString('latin1') === 'OggS') {
    return 'audio/ogg';
  }
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buffer.length > 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    return 'audio/mp4';
  }
  if (buffer.length > 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'audio/webm';
  }
  if (buffer.length > 4 && buffer.subarray(0, 4).toString('latin1') === 'fLaC') {
    return 'audio/flac';
  }
  return null;
}

/** Width and height from the first bytes of a PNG, GIF, JPEG or WebP image. */
export function imageSize(buffer) {
  if (!buffer || buffer.length < 10) return null;
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  const head = buffer.subarray(0, 6).toString('latin1');
  if (head === 'GIF89a' || head === 'GIF87a') {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = buffer[offset + 1];
      while (marker === 0xff && offset + 2 < buffer.length) {
        offset += 1;
        marker = buffer[offset + 1];
      }
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buffer.length) return null;
      const length = buffer.readUInt16BE(offset);
      if (length < 2) return null;
      const isStart =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isStart) {
        if (offset + 7 > buffer.length) return null;
        return {
          height: buffer.readUInt16BE(offset + 3),
          width: buffer.readUInt16BE(offset + 5),
        };
      }
      offset += length;
    }
    return null;
  }
  if (
    buffer.length >= 30 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    const kind = buffer.subarray(12, 16).toString('latin1');
    if (kind === 'VP8 ') {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') {
      const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
      return { width, height };
    }
    return null;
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
