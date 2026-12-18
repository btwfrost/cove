// Old pictures and clips that nothing points at any more.
//
// A person can upload a picture, then delete the message that held it, or
// change their avatar. The row and the bucket object would otherwise stay for
// ever. This job looks for those rows, waits a week in case something still
// wants them, and removes them.
//
// It never deletes a row that a message, a direct message, an avatar, a banner,
// a server icon or a server banner still uses. Every error is caught: the job
// must never stop the app.
import { all, run } from './db.mjs';
import { forgetMediaObject } from './mediaStore.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 7;
const BATCH = 300;

/** Removes one batch. Returns the number of rows removed. */
export async function pruneMediaOnce(now = Date.now()) {
  const cutoff = now - KEEP_DAYS * DAY_MS;
  const rows = await all(
    `SELECT m.id, m.url, m.kind FROM media m
      WHERE m.created_at < $1
        AND NOT EXISTS (
          SELECT 1 FROM messages x WHERE x.media_id = m.id OR m.id = ANY(x.media_ids)
        )
        AND NOT EXISTS (
          SELECT 1 FROM dm_messages x WHERE x.media_id = m.id OR m.id = ANY(x.media_ids)
        )
        AND NOT EXISTS (
          SELECT 1 FROM users u
           WHERE u.avatar_media_id = m.id
              OR u.banner_media_id = m.id
              OR u.background_media_id = m.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM guilds g
           WHERE g.icon_media_id = m.id OR g.banner_media_id = m.id
        )
        AND NOT EXISTS (SELECT 1 FROM guild_emojis e WHERE e.media_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM guild_stickers s WHERE s.media_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM guild_sounds s WHERE s.media_id = m.id)
      LIMIT ${BATCH}`,
    [cutoff],
  );

  let removed = 0;
  for (const row of rows) {
    try {
      // Object first: if the bucket refuses, the row stays so the next run can
      // retry, and the bucket does not keep bytes that nothing points at.
      await forgetMediaObject(row);
      const gone = await run('DELETE FROM media WHERE id = $1', [row.id]);
      // run() may not report a count, so count the row we asked to remove.
      removed += gone?.rowCount ?? 1;
    } catch {
      // One bad row must not stop the batch.
    }
  }
  return removed;
}

let started = false;

/** Runs once shortly after boot, then once a day. */
export function startMediaPrune() {
  if (started) return;
  started = true;

  const tick = () =>
    pruneMediaOnce()
      .then((count) => {
        if (count > 0) console.log(`[media] pruned ${count} unused file(s)`);
      })
      .catch(() => undefined);

  const first = setTimeout(tick, 60_000);
  first.unref?.();
  setInterval(tick, DAY_MS).unref();
}
