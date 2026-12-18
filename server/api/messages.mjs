// Message shaping helpers: reactions, attachments and reply details.
import { all } from '../db.mjs';
import { mediaUrl } from '../public.mjs';
import { embedsFromRow } from '../embeds.mjs';
import { componentsFromRow } from '../components.mjs';

export async function reactionsFor(messageIds) {
  const map = new Map();
  if (messageIds.length === 0) return map;
  const rows = await all(
    'SELECT message_id, user_id, emoji FROM reactions WHERE message_id = ANY($1::text[])',
    [messageIds],
  );
  for (const row of rows) {
    const list = map.get(row.message_id) ?? [];
    list.push({ emoji: row.emoji, userId: row.user_id });
    map.set(row.message_id, list);
  }
  return map;
}

export function shapeMessage(row, reactions, extra = {}) {
  const grouped = {};
  for (const r of reactions ?? []) {
    grouped[r.emoji] = grouped[r.emoji] ? [...grouped[r.emoji], r.userId] : [r.userId];
  }
  return {
    id: row.id,
    channelId: row.channel_id,
    authorId: row.author_id,
    content: row.content,
    createdAt: row.created_at,
    editedAt: row.edited_at ?? null,
    reactions: grouped,
    replyTo: extra.replyTo ?? null,
    replyCount: extra.replyCount ?? 0,
    pinned: Boolean(extra.pinned),
    // Set when the message is one server sticker. The picture is in attachments.
    stickerId: row.sticker_id ?? null,
    forumTitle: row.forum_title ?? null,
    forumTags: Array.isArray(row.forum_tags) ? row.forum_tags : [],
    forumLocked: Boolean(row.forum_locked),
    forumPinnedAt: row.forum_pinned_at == null ? null : Number(row.forum_pinned_at),
    // Every file on the message, oldest field first. The `media*` fields below
    // stay for an older client and carry the first file.
    attachments:
      Array.isArray(row.media_items) && row.media_items.length
        ? row.media_items
        : row.media_id
          ? [
              {
                url: mediaUrl(row.media_id),
                type: String(row.media_mime ?? '').startsWith('video/')
                  ? 'video'
                  : String(row.media_mime ?? '').startsWith('image/')
                    ? 'image'
                    : 'file',
                name: row.media_name ?? null,
                size: row.media_size ?? null,
              },
            ]
          : [],
    mediaUrl: mediaUrl(row.media_id),
    mediaType: row.media_id
      ? String(row.media_mime ?? '').startsWith('video/')
        ? 'video'
        : String(row.media_mime ?? '').startsWith('image/')
          ? 'image'
          : 'file'
      : null,
    mediaName: row.media_name ?? null,
    mediaSize: row.media_size ?? null,
    embeds: embedsFromRow(row),
    components: componentsFromRow(row),
    webhook: row.webhook_name
      ? { name: row.webhook_name, avatarUrl: row.webhook_avatar_url ?? null }
      : null,
    forwardedFrom: row.forwarded_from ?? null,
  };
}

/** The quoted parent and the reply count for a page of messages, in two queries. */
export async function replyInfoFor(rows) {
  const parents = new Map();
  const counts = new Map();
  const ids = rows.map((row) => row.id);
  const parentIds = [...new Set(rows.map((row) => row.parent_id).filter(Boolean))];

  // Two independent reads. Running them together saves two round trips on
  // every channel open, which matters when the database is far away. The reply
  // count and the pin flag share one query, so a normal page needs two waits.
  const [found, meta] = await Promise.all([
    parentIds.length
      ? all(
          `SELECT m.id, m.content, m.sticker_id,
                  COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS display_name
             FROM messages m
             JOIN users u ON u.id = m.author_id
             JOIN channels c ON c.id = m.channel_id
             LEFT JOIN guild_members gm ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id
            WHERE m.id = ANY($1::text[])`,
          [parentIds],
        )
      : Promise.resolve([]),
    ids.length
      ? all(
          `SELECT m.id,
                  (SELECT count(*)::int FROM messages r WHERE r.parent_id = m.id) AS replies,
                  (p.message_id IS NOT NULL) AS pinned
             FROM messages m
             LEFT JOIN message_pins p ON p.message_id = m.id
            WHERE m.id = ANY($1::text[])`,
          [ids],
        )
      : Promise.resolve([]),
  ]);

  const pinnedIds = new Set();
  for (const parent of found) {
    parents.set(parent.id, {
      id: parent.id,
      authorName: parent.display_name,
      content: String(parent.content || (parent.sticker_id ? 'Sticker' : '')).slice(0, 80),
    });
  }
  for (const entry of meta) {
    counts.set(entry.id, entry.replies);
    if (entry.pinned) pinnedIds.add(entry.id);
  }

  return (row) => ({
    replyTo: row.parent_id ? parents.get(row.parent_id) ?? null : null,
    replyCount: counts.get(row.id) ?? 0,
    pinned: pinnedIds.has(row.id),
  });
}
