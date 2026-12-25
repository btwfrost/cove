/** Direct messages: one to one, and named groups. */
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
  return one(
    'SELECT * FROM dms WHERE user_a = $1 AND user_b = $2 AND is_group = FALSE',
    [userA, userB],
  );
}

export async function openDm(a, b, requesterId = null) {
  const existing = await dmBetween(a, b);
  if (existing) return existing;
  const id = crypto.randomUUID();
  const [userA, userB] = ordered(a, b);
  const at = Date.now();
  await run(
    `INSERT INTO dms (id, user_a, user_b, is_group, name, created_at, request_state, requested_by, requested_at)
     VALUES ($1, $2, $3, FALSE, NULL, $4, $5, $6, $7)`,
    [
      id,
      userA,
      userB,
      at,
      requesterId ? 'pending' : 'accepted',
      requesterId,
      requesterId ? at : null,
    ],
  );
  await run(
    'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [id, userA, at],
  );
  await run(
    'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [id, userB, at],
  );
  return dmById(id);
}

/** Every member of a conversation, oldest first. Legacy pairs are included. */
export async function dmMemberIds(dmId) {
  const rows = await all(
    'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id',
    [dmId],
  );
  if (rows.length) return rows.map((row) => row.user_id);
  const dm = await dmById(dmId);
  if (!dm) return [];
  return [dm.user_a, dm.user_b].filter(Boolean);
}

/** The other people in a conversation, never the viewer. */
export async function dmOtherMemberIds(dmId, userId) {
  return (await dmMemberIds(dmId)).filter((id) => id !== userId);
}

/** The dm when this user is a member, else null. One read, group or pair. */
export async function dmForUser(dmId, userId) {
  return one(
    `SELECT d.* FROM dms d
      WHERE d.id = $1
        AND (d.user_a = $2 OR d.user_b = $2
          OR EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $2))`,
    [dmId, userId],
  );
}

/** The other person in a one to one thread, or null for a group. */
export function otherMember(dm, userId) {
  if (!dm || dm.is_group) return null;
  return dm.user_a === userId ? dm.user_b : dm.user_a;
}

/** Everyone in a group, in the order they joined. */
export async function dmMembers(dm) {
  const rows = await all(
    `SELECT u.* FROM dm_members m
       JOIN users u ON u.id = m.user_id
      WHERE m.dm_id = $1
      ORDER BY m.joined_at, u.display_name`,
    [dm.id],
  );
  if (rows.length) return rows.map((row) => publicUser(row));
  const ids = [dm.user_a, dm.user_b].filter(Boolean);
  if (!ids.length) return [];
  const fallback = await all('SELECT * FROM users WHERE id = ANY($1::text[])', [ids]);
  return fallback.map((row) => publicUser(row));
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

export function shapeDmMessage(row, items = null, author = null) {
  const list = items ?? mediaIdsOf(row).map((id) => ({ url: mediaUrl(id), type: 'image', name: null, size: null }));
  const first = list[0] ?? null;
  return {
    id: row.id,
    dmId: row.dm_id,
    authorId: row.author_id,
    // A snapshot so a removed member's words keep their name and face.
    author: author ?? null,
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
  // The read marker, the newest message and the unread count are independent.
  const [read, last, unread] = await Promise.all([
    one('SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2', [
      dm.id,
      viewerId,
    ]),
    one('SELECT * FROM dm_messages WHERE dm_id = $1 ORDER BY created_at DESC LIMIT 1', [
      dm.id,
    ]),
    one(
      `SELECT COUNT(*)::int AS n FROM dm_messages
        WHERE dm_id = $1 AND author_id <> $2
          AND created_at > COALESCE((
            SELECT last_read_at FROM dm_reads WHERE dm_id = $1 AND user_id = $2
          ), 0)`,
      [dm.id, viewerId],
    ),
  ]);
  const lastReadAt = read?.last_read_at ?? 0;
  const [lastItems, lastAuthor] = last
    ? await Promise.all([
        mediaItemsFor(mediaIdsOf(last)),
        one('SELECT * FROM users WHERE id = $1', [last.author_id]),
      ])
    : [[], null];
  const pending = !dm.is_group && dm.request_state === 'pending';
  const base = {
    id: dm.id,
    isGroup: Boolean(dm.is_group),
    name: dm.is_group ? (dm.name ?? null) : null,
    lastReadAt,
    requestState: pending ? 'pending' : 'accepted',
    requestedBy: pending ? (dm.requested_by ?? null) : null,
    requestedAt: pending ? Number(dm.requested_at) || null : null,
    lastMessage: last
      ? shapeDmMessage(last, lastItems, lastAuthor ? publicUser(lastAuthor) : null)
      : null,
  };
  if (dm.is_group) {
    return {
      dm: { ...base, peer: null, members: await dmMembers(dm) },
      unread: unread?.n ?? 0,
    };
  }
  const peerId = otherMember(dm, viewerId);
  const peer = peerId ? await one('SELECT * FROM users WHERE id = $1', [peerId]) : null;
  return {
    dm: {
      ...base,
      peer: peer ? publicUser(peer) : null,
    },
    unread: pending ? 0 : (unread?.n ?? 0),
  };
}

/**
 * Per-member views for a group fan-out: one member list, one newest message
 * and one unread read for the whole group, instead of a full dmPayload each.
 */
export async function dmGroupViews(dm, memberIds) {
  const ids = [...new Set(memberIds)].filter(Boolean);
  const views = new Map();
  if (!ids.length) return views;
  const [last, members, counts] = await Promise.all([
    one('SELECT * FROM dm_messages WHERE dm_id = $1 ORDER BY created_at DESC LIMIT 1', [dm.id]),
    dmMembers(dm),
    all(
      `SELECT ids.user_id,
              COALESCE(r.last_read_at, 0) AS last_read_at,
              (SELECT count(*)::int
                 FROM dm_messages msg
                WHERE msg.dm_id = $1 AND msg.author_id <> ids.user_id
                  AND msg.created_at > COALESCE(r.last_read_at, 0)) AS unread
         FROM unnest($2::text[]) AS ids(user_id)
         LEFT JOIN dm_reads r ON r.dm_id = $1 AND r.user_id = ids.user_id`,
      [dm.id, ids],
    ),
  ]);
  const [lastItems, lastAuthor] = last
    ? await Promise.all([
        mediaItemsFor(mediaIdsOf(last)),
        one('SELECT * FROM users WHERE id = $1', [last.author_id]),
      ])
    : [[], null];
  const lastMessage = last
    ? shapeDmMessage(last, lastItems, lastAuthor ? publicUser(lastAuthor) : null)
    : null;
  const byUser = new Map(counts.map((row) => [row.user_id, row]));
  for (const memberId of ids) {
    const row = byUser.get(memberId);
    views.set(memberId, {
      dm: {
        id: dm.id,
        isGroup: true,
        name: dm.name ?? null,
        lastReadAt: row?.last_read_at ?? 0,
        requestState: 'accepted',
        requestedBy: null,
        requestedAt: null,
        lastMessage,
        peer: null,
        members,
      },
      unread: row?.unread ?? 0,
    });
  }
  return views;
}

export async function dmList(userId) {
  // One read for the whole list: peer, read marker, last message and unread
  // count come back together. Groups use dm_members and load their member
  // lists in one more query below.
  const rows = await all(
    `SELECT d.id AS dm_id,
            d.is_group,
            d.name AS dm_name,
            d.request_state,
            d.requested_by,
            d.requested_at,
            p.*,
            COALESCE(r.last_read_at, 0) AS last_read_at,
            lm.id AS last_message_id,
            lm.author_id AS last_author_id,
            lm.content AS last_content,
            lm.created_at AS last_created_at,
            lm.edited_at AS last_edited_at,
            lm.media_id AS last_media_id,
            lm.media_ids AS last_media_ids,
            COALESCE(un.n, 0) AS unread
       FROM dms d
       LEFT JOIN users p ON NOT d.is_group
         AND p.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
       LEFT JOIN dm_reads r ON r.dm_id = d.id AND r.user_id = $1
       LEFT JOIN LATERAL (
         SELECT m.id, m.author_id, m.content, m.created_at, m.edited_at, m.media_id, m.media_ids
           FROM dm_messages m
          WHERE m.dm_id = d.id
          ORDER BY m.created_at DESC
          LIMIT 1
       ) lm ON TRUE
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS n
           FROM dm_messages m
          WHERE m.dm_id = d.id AND m.author_id <> $1 AND m.created_at > COALESCE(r.last_read_at, 0)
            AND (d.is_group OR d.request_state = 'accepted')
       ) un ON TRUE
      WHERE (EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $1)
             OR d.user_a = $1 OR d.user_b = $1)
        AND (d.is_group OR d.request_state = 'accepted' OR lm.id IS NOT NULL)
        AND (d.is_group OR (p.id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $1 AND b.blocked_id = p.id)
              OR (b.blocked_id = $1 AND b.blocker_id = p.id)
        )))
      ORDER BY COALESCE(lm.created_at, d.created_at) DESC
      LIMIT 100`,
    [userId],
  );

  const groupIds = rows.filter((row) => row.is_group).map((row) => row.dm_id);
  const lastMessages = rows.flatMap((row) =>
    row.last_message_id
      ? [
          {
            media_id: row.last_media_id,
            media_ids: row.last_media_ids,
          },
        ]
      : [],
  );
  const lastAuthorIds = [
    ...new Set(rows.flatMap((row) => (row.last_author_id ? [row.last_author_id] : []))),
  ];
  // Group members, last-message files and last-message authors are three
  // independent reads. A DM list should not wait for them one by one.
  const [memberRows, mediaMap, lastAuthorRows] = await Promise.all([
    groupIds.length
      ? all(
          `SELECT m.dm_id, u.* FROM dm_members m
             JOIN users u ON u.id = m.user_id
            WHERE m.dm_id = ANY($1::text[])
            ORDER BY m.joined_at, u.display_name`,
          [groupIds],
        )
      : Promise.resolve([]),
    mediaItemsByIds(lastMessages.flatMap(mediaIdsOf)),
    lastAuthorIds.length
      ? all('SELECT * FROM users WHERE id = ANY($1::text[])', [lastAuthorIds])
      : Promise.resolve([]),
  ]);
  const groupMembers = new Map();
  for (const row of memberRows) {
    const list = groupMembers.get(row.dm_id) ?? [];
    list.push(publicUser(row));
    groupMembers.set(row.dm_id, list);
  }
  const lastAuthorMap = new Map(lastAuthorRows.map((row) => [row.id, publicUser(row)]));
  return rows.map((row) => {
    const last = row.last_message_id
      ? shapeDmMessage(
          {
            id: row.last_message_id,
            dm_id: row.dm_id,
            author_id: row.last_author_id,
            content: row.last_content,
            created_at: row.last_created_at,
            edited_at: row.last_edited_at,
            media_id: row.last_media_id,
            media_ids: row.last_media_ids,
          },
          mediaIdsOf({ media_id: row.last_media_id, media_ids: row.last_media_ids }).flatMap(
            (id) => (mediaMap.has(id) ? [mediaMap.get(id)] : []),
          ),
          lastAuthorMap.get(row.last_author_id) ?? null,
        )
      : null;
    const pending = !row.is_group && row.request_state === 'pending';
    const base = {
      id: row.dm_id,
      isGroup: Boolean(row.is_group),
      name: row.is_group ? (row.dm_name ?? null) : null,
      lastReadAt: row.last_read_at,
      requestState: pending ? 'pending' : 'accepted',
      requestedBy: pending ? (row.requested_by ?? null) : null,
      requestedAt: pending ? Number(row.requested_at) || null : null,
      lastMessage: last,
    };
    return {
      dm: row.is_group
        ? { ...base, peer: null, members: groupMembers.get(row.dm_id) ?? [] }
        : { ...base, peer: publicUser(row) },
      unread: row.unread,
    };
  });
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
  const [map, authorRows] = await Promise.all([
    mediaItemsByIds(rows.flatMap(mediaIdsOf)),
    rows.length
      ? all('SELECT * FROM users WHERE id = ANY($1::text[])', [
          [...new Set(rows.map((row) => row.author_id))],
        ])
      : Promise.resolve([]),
  ]);
  const authors = new Map(authorRows.map((row) => [row.id, publicUser(row)]));
  return rows.map((row) =>
    shapeDmMessage(
      row,
      mediaIdsOf(row).flatMap((id) => (map.has(id) ? [map.get(id)] : [])),
      authors.get(row.author_id) ?? null,
    ),
  );
}
