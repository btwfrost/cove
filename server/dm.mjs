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

/** The ids of every file on a row, in order. */
function mediaIdsOf(row) {
  if (Array.isArray(row.media_ids) && row.media_ids.length) return row.media_ids;
  return row.media_id ? [row.media_id] : [];
}

/** One attachment, ready for the browser. */
function attachment(id, meta) {
  const mime = String(meta.mime ?? '');
  return {
    url: mediaUrl(id),
    type: mime.startsWith('video/') ? 'video' : mime.startsWith('image/') ? 'image' : 'file',
    name: meta.name ?? null,
    size: meta.size ?? null,
  };
}

/** Every upload for a set of ids, so a page of messages needs one query. */
export async function mediaItemsByIds(ids) {
  const wanted = [...new Set((ids ?? []).filter(Boolean))];
  const map = new Map();
  if (!wanted.length) return map;
  const rows = await all('SELECT id, mime, name, size FROM media WHERE id = ANY($1::text[])', [wanted]);
  for (const row of rows) map.set(row.id, attachment(row.id, row));
  return map;
}

/** The files for one ordered list of ids. */
export async function mediaItemsFor(ids) {
  const map = await mediaItemsByIds(ids);
  return (ids ?? []).flatMap((id) => (map.has(id) ? [map.get(id)] : []));
}

export function shapeDmMessage(row, items = null) {
  const list = items ?? mediaIdsOf(row).map((id) => ({ url: mediaUrl(id), type: 'image', name: null, size: null }));
  const first = list[0] ?? null;
  return {
    id: row.id,
    dmId: row.dm_id,
    authorId: row.author_id,
    content: row.content,
    createdAt: row.created_at,
    editedAt: row.edited_at ?? null,
    attachments: list,
    mediaUrl: first?.url ?? null,
    mediaType: first?.type ?? null,
    mediaName: first?.name ?? null,
    mediaSize: first?.size ?? null,
  };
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
  const lastItems = last ? await mediaItemsFor(mediaIdsOf(last)) : [];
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
      lastMessage: last ? shapeDmMessage(last, lastItems) : null,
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
  // Each row needs a peer, a read marker, a last message and a count. Running
  // the rows together turns one long chain into a few short waits.
  return Promise.all(rows.map((row) => dmPayload(row, userId)));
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
  const map = await mediaItemsByIds(rows.flatMap(mediaIdsOf));
  return rows.map((row) =>
    shapeDmMessage(
      row,
      mediaIdsOf(row).flatMap((id) => (map.has(id) ? [map.get(id)] : [])),
    ),
  );
}
