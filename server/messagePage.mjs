import { all } from './db.mjs';
import { channelAccessFlags } from './perms.mjs';
import { mediaUrl } from './public.mjs';

/** Adds every file on each row, in order, so a row can draw them. */
export async function withMessageMedia(rows, mediaTypes) {
  const ids = [];
  for (const row of rows) {
    row.media_list =
      Array.isArray(row.media_ids) && row.media_ids.length
        ? row.media_ids
        : row.media_id
          ? [row.media_id]
          : [];
    ids.push(...row.media_list);
  }
  const metas = await mediaTypes(ids);
  for (const row of rows) {
    row.media_items = (row.media_list ?? []).flatMap((id) => {
      const meta = metas.get(id);
      if (!meta) return [];
      const mime = String(meta.mime ?? '');
      return [
        {
          url: mediaUrl(id),
          type: mime.startsWith('video/')
            ? 'video'
            : mime.startsWith('image/')
              ? 'image'
              : 'file',
          name: meta.name ?? null,
          size: meta.size ?? null,
        },
      ];
    });
    const first = row.media_items[0] ?? null;
    row.media_mime = first
      ? first.type === 'video'
        ? 'video/'
        : first.type === 'image'
          ? 'image/'
          : 'file/'
      : null;
    row.media_name = first?.name ?? null;
    row.media_size = first?.size ?? null;
  }
  return rows;
}

/** Poll results and this viewer's own vote for a list of messages. */
export async function pollsFor(messageIds, viewerId) {
  const map = new Map();
  if (!messageIds.length) return map;
  const rows = await all('SELECT * FROM polls WHERE message_id = ANY($1::text[])', [messageIds]);
  if (!rows.length) return map;
  const ids = rows.map((row) => row.message_id);
  // The totals and this viewer's own vote are independent reads.
  const [counts, mine] = await Promise.all([
    all(
      `SELECT message_id, option_index, count(*)::int AS n
         FROM poll_votes WHERE message_id = ANY($1::text[])
        GROUP BY message_id, option_index`,
      [ids],
    ),
    viewerId
      ? all(
          'SELECT message_id, option_index FROM poll_votes WHERE message_id = ANY($1::text[]) AND user_id = $2',
          [ids, viewerId],
        )
      : Promise.resolve([]),
  ]);
  const countMap = new Map();
  for (const entry of counts) {
    const byOption = countMap.get(entry.message_id) ?? new Map();
    byOption.set(entry.option_index, entry.n);
    countMap.set(entry.message_id, byOption);
  }
  const mineMap = new Map(mine.map((entry) => [entry.message_id, entry.option_index]));
  for (const row of rows) {
    const byOption = countMap.get(row.message_id) ?? new Map();
    const options = (Array.isArray(row.options) ? row.options : []).map((text, index) => ({
      text: String(text),
      votes: byOption.get(index) ?? 0,
    }));
    const totalVotes = options.reduce((sum, option) => sum + option.votes, 0);
    map.set(row.message_id, {
      question: row.question,
      options,
      totalVotes,
      myVote: mineMap.has(row.message_id) ? mineMap.get(row.message_id) : null,
      expiresAt: row.expires_at == null ? null : Number(row.expires_at),
      closed: Boolean(row.expires_at != null && Number(row.expires_at) <= Date.now()),
    });
  }
  return map;
}

/** Reads one newest-first page of channel rows. The caller checks access first. */
export async function recentChannelPage(channelId, limit, before = null) {
  if (Number.isFinite(before) && before > 0) {
    return all(
      'SELECT * FROM messages WHERE channel_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT $3',
      [channelId, before, limit],
    );
  }
  return all('SELECT * FROM messages WHERE channel_id = $1 ORDER BY created_at DESC LIMIT $2', [
    channelId,
    limit,
  ]);
}

/**
 * Shapes one newest-first page of channel rows for the browser. The caller
 * has already checked that this person may see the channel.
 */
export async function shapeChannelPage(rows, channel, userId, limit, deps) {
  const { reactionsFor, replyInfoFor, shapeMessage, mediaTypes } = deps;
  rows.reverse();
  const ids = rows.map((row) => row.id);
  // These answers do not need each other. One wait is shorter than five on a
  // database across the network, which is what a channel switch feels like.
  const [, reactions, info, flags, polls] = await Promise.all([
    withMessageMedia(rows, mediaTypes),
    reactionsFor(ids),
    replyInfoFor(rows),
    // The open channel needs these before it draws the box and message tools,
    // so a read-only channel shows a lock instead of controls that refuse.
    channelAccessFlags(channel.id, channel.guild_id, userId),
    pollsFor(ids, userId),
  ]);
  const messages = rows.map((row) => shapeMessage(row, reactions.get(row.id), info(row)));
  for (const message of messages) {
    const poll = polls.get(message.id);
    if (poll) message.poll = poll;
  }
  return {
    messages,
    hasMore: rows.length === limit,
    ...flags,
  };
}
