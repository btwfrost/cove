// One place decides where a picture or a clip lives. With the four R2
// variables set, the bytes go to a private bucket and Postgres keeps only the
// row and the object key. Without them, the bytes stay in Postgres as before.
import { run } from './db.mjs';
import { deleteObject, putObject, r2Config } from './r2.mjs';

export function storageName() {
  return r2Config() ? 'r2' : 'postgres';
}

/**
 * Saves the bytes and the row. Returns the media record the client uses; the
 * address always points at this app, so the permission checks still run.
 */
export async function saveMedia({ id, ownerId, kind, mime, bytes, createdAt, name = null }) {
  const config = r2Config();
  if (!config) {
    await run(
      'INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at, name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [id, ownerId, kind, mime, bytes, bytes.length, createdAt, name],
    );
    return { id, url: `/api/media/${id}`, mime };
  }

  // The key is stored in the `url` column. It is not a link: it only tells the
  // server where the object sits in the private bucket.
  const key = `media/${id}`;
  await putObject(key, bytes, { contentType: mime });
  try {
    await run(
      `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at, name)
       VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8)`,
      [id, ownerId, kind, mime, key, bytes.length, createdAt, name],
    );
  } catch (error) {
    // No row means no pointer for the prune to follow; remove the object now.
    await deleteObject(key).catch(() => undefined);
    throw error;
  }
  return { id, url: `/api/media/${id}`, mime };
}

/**
 * Removes the stored object for one media row, then leaves the row to the
 * caller. It throws when the bucket refuses, so the caller can keep the row
 * and try again tomorrow instead of losing the only record of the object.
 */
export async function forgetMediaObject(row) {
  if (!row?.url) return;
  await deleteObject(row.url);
}
