/** One to one messages between friends. */
import crypto from 'node:crypto';
import { all, one, run } from './db.mjs';
import { mediaUrl, publicUser } from './public.mjs';

/** user_a is always the smaller id, so a pair can only exist once. */
function ordered(a, b) {
  return a < b ? [a, b] : [b, a];
}

export async function dmById(id) {
  return one('SELECT * FROM dms WHERE id = $1', [id]);
}

export async function dmBetween(a, b) {
  const [userA, userB] = ordered(a, b);
  return one('SELECT * FROM dms WHERE user_a = $1 AND user_b = $2', [userA, userB]);
}

export async function openDm(a, b) {
  const existing = await dmBetween(a, b);
  if (existing) return existing;
  const id = crypto.randomUUID();
  const [userA, userB] = ordered(a, b);
  await run('INSERT INTO dms (id, user_a, user_b, created_at) VALUES ($1, $2, $3, $4)', [
    id,
    userA,
    userB,
    Date.now(),
  ]);
  return dmById(id);
}

/** The dm when this user is one of the two people in it, else null. */
export async function dmForUser(dmId, userId) {
  const dm = await dmById(dmId);
  if (!dm) return null;
  return dm.user_a === userId || dm.user_b === userId ? dm : null;
}

export function otherMember(dm, userId) {
  return dm.user_a === userId ? dm.user_b : dm.user_a;
}

export function shapeDmMessage(row, meta = null) {
  const mime = String(meta?.mime ?? '');
  return {
    id: row.id,
    dmId: row.dm_id,
    authorId: row.author_id,
    content: row.content,
    createdAt: row.created_at,
    editedAt: row.edited_at ?? null,
    mediaUrl: mediaUrl(row.media_id),
    // Without metadata an older row is a picture. New rows carry the type.
    mediaType: row.media_id
      ? mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('image/')
          ? 'image'
          : meta
            ? 'file'
            : 'image'
      : null,
    mediaName: meta?.name ?? null,
    mediaSize: meta?.size ?? null,
  };
}

/** The type, name and size of one upload. */
async function mediaMeta(mediaId) {
  if (!mediaId) return null;
  return one('SELECT mime, name, size FROM media WHERE id = $1', [mediaId]);
}

export async function dmPayload(dm, viewerId) {
  const peerId = otherMember(dm, viewerId);
  const peer = await one('SELECT * FROM users WHERE id = $1', [peerId]);
  const read = await one('SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2', [
    dm.id,
    viewerId,
  ]);
  const lastReadAt = read?.last_read_at ?? 0;
  const last = await one(
    'SELECT * FROM dm_messages WHERE dm_id = $1 ORDER BY created_at DESC LIMIT 1',
    [dm.id],
  );
  const lastMedia = await mediaMeta(last?.media_id);
  const unread = await one(
    `SELECT COUNT(*)::int AS n FROM dm_messages
      WHERE dm_id = $1 AND author_id <> $2 AND created_at > $3`,
    [dm.id, viewerId, lastReadAt],
  );
  return {
    dm: {
      id: dm.id,
      peer: peer ? publicUser(peer) : null,
      lastReadAt,
      lastMessage: last ? shapeDmMessage(last, lastMedia) : null,
    },
    unread: unread?.n ?? 0,
  };
}

export async function dmList(userId) {
  const rows = await all(
    `SELECT d.*,
            COALESCE((SELECT MAX(m.created_at) FROM dm_messages m WHERE m.dm_id = d.id), d.created_at) AS sort_at
       FROM dms d
      WHERE (d.user_a = $1 OR d.user_b = $1)
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $1 AND b.blocked_id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END)
              OR (b.blocked_id = $1 AND b.blocker_id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END)
        )
      ORDER BY sort_at DESC
      LIMIT 100`,
    [userId],
  );
  const out = [];
  for (const row of rows) out.push(await dmPayload(row, userId));
  return out;
}

export async function recentDmMessages(dmId, before, limit) {
  const rows =
    Number.isFinite(before) && before > 0
      ? await all(
          'SELECT * FROM dm_messages WHERE dm_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT $3',
          [dmId, before, limit],
        )
      : await all(
          'SELECT * FROM dm_messages WHERE dm_id = $1 ORDER BY created_at DESC LIMIT $2',
          [dmId, limit],
        );
  rows.reverse();
  const ids = rows.map((row) => row.media_id).filter(Boolean);
  const metas = new Map();
  if (ids.length) {
    const found = await all('SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])', [ids]);
    for (const row of found) metas.set(row.id, row);
  }
  return rows.map((row) => shapeDmMessage(row, metas.get(row.media_id) ?? null));
}
