// One place decides where a picture or a clip lives. With the five R2
// variables set, the bytes go to the bucket and Postgres keeps only the row.
// Without them, the bytes stay in Postgres exactly as before.
import { run } from './db.mjs';
import { putObject, r2Config } from './r2.mjs';

export function storageName() {
  return r2Config() ? 'r2' : 'postgres';
}

/**
 * Saves the bytes and the row. Returns the media record the client uses; the
 * address always points at this app, so the permission checks still run.
 */
export async function saveMedia({ id, ownerId, kind, mime, bytes, createdAt }) {
  const config = r2Config();
  if (!config) {
    await run(
      'INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, ownerId, kind, mime, bytes, bytes.length, createdAt],
    );
    return { id, url: `/api/media/${id}`, mime };
  }

  const key = `media/${id}`;
  const cacheControl =
    kind === 'message' || kind === 'video'
      ? 'private, max-age=86400'
      : 'public, max-age=31536000, immutable';
  const url = await putObject(key, bytes, { contentType: mime, cacheControl });
  await run(
    `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at)
     VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)`,
    [id, ownerId, kind, mime, url, bytes.length, createdAt],
  );
  return { id, url: `/api/media/${id}`, mime };
}
