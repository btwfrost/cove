// Media references and safe cleanup for emoji, stickers and sounds.
import { one, run } from './db.mjs';
import { forgetMediaObject } from './mediaStore.mjs';

/** True while a message, profile, server or server asset still points at it. */
export async function mediaStillUsed(mediaId) {
  const row = await one(
    `SELECT 1 AS ok WHERE
       EXISTS (SELECT 1 FROM messages WHERE media_id = $1 OR $1 = ANY(media_ids))
       OR EXISTS (SELECT 1 FROM dm_messages WHERE media_id = $1 OR $1 = ANY(media_ids))
       OR EXISTS (SELECT 1 FROM guild_emojis WHERE media_id = $1)
       OR EXISTS (SELECT 1 FROM guild_stickers WHERE media_id = $1)
       OR EXISTS (SELECT 1 FROM guild_sounds WHERE media_id = $1)
       OR EXISTS (SELECT 1 FROM guilds WHERE icon_media_id = $1 OR banner_media_id = $1)
       OR EXISTS (SELECT 1 FROM users WHERE avatar_media_id = $1 OR banner_media_id = $1 OR background_media_id = $1)`,
    [mediaId],
  );
  return Boolean(row);
}

/**
 * Removes an upload once nothing points at it. The bucket object goes first;
 * if the store refuses, the row stays so the daily prune can try again.
 */
export async function releaseMedia(mediaId) {
  if (await mediaStillUsed(mediaId)) return false;
  const picture = await one('SELECT id, url FROM media WHERE id = $1', [mediaId]);
  if (!picture) return false;
  try {
    await forgetMediaObject(picture);
    await run('DELETE FROM media WHERE id = $1', [picture.id]);
    return true;
  } catch {
    return false;
  }
}
