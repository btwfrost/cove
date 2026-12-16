import { all, one, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { mediaUrl } from '../../public.mjs';

/** Pinned messages in a channel. */
export function registerPins(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    membership,
    channelVisible,
    withMedia,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
  } = ctx;

  const MAX_PINS = 50;

  // Any member who can see the channel can read its pins. The query joins the
  // live message row, so a deleted message can never appear here.
  router.get('/channels/:channelId/pins', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel || channel.type !== 'text') return fail(res, 404, 'Channel not found.');
    const rows = await all(
      `SELECT m.*, p.pinned_at,
              u.display_name, u.avatar_color, u.avatar_media_id
         FROM message_pins p
         JOIN messages m ON m.id = p.message_id
         JOIN users u ON u.id = m.author_id
        WHERE p.channel_id = $1
        ORDER BY p.pinned_at DESC
        LIMIT $2`,
      [channel.id, MAX_PINS],
    );
    await withMedia(rows);
    res.json({
      pins: rows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        authorId: row.author_id,
        authorName: row.display_name,
        authorColor: row.avatar_color,
        authorAvatarUrl: mediaUrl(row.avatar_media_id),
        content: row.content,
        createdAt: row.created_at,
        pinnedAt: row.pinned_at,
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
        attachments: row.media_items ?? [],
      })),
    });
  });

  router.put('/messages/:messageId/pin', requireAuth, async (req, res) => {
    if (!rateLimit(`pin:${req.user.id}`, 30, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel || channel.type !== 'text') return fail(res, 404, 'Message not found.');
    if (row.parent_id) return fail(res, 400, 'Pin a message in the channel, not a thread reply.');

    const mine = await membership(channel.guild_id, req.user.id);
    if (!mine || (mine.role !== 'owner' && mine.role !== 'admin')) {
      return fail(res, 403, 'Only the owner and admins can pin messages.');
    }

    const existing = await one('SELECT 1 AS pinned FROM message_pins WHERE message_id = $1', [row.id]);
    if (!existing) {
      const count = await one(
        'SELECT count(*)::int AS n FROM message_pins WHERE channel_id = $1',
        [channel.id],
      );
      if ((count?.n ?? 0) >= MAX_PINS) {
        return fail(res, 400, `A channel can hold ${MAX_PINS} pins. Remove one first.`);
      }
      await run(
        'INSERT INTO message_pins (message_id, channel_id, pinned_by, pinned_at) VALUES ($1, $2, $3, $4)',
        [row.id, channel.id, req.user.id, now()],
      );
      await broadcastChannel(channel.id, channel.guild_id, {
        type: 'message:pin',
        channelId: channel.id,
        messageId: row.id,
        pinned: true,
      });
    }

    await withMedia([row]);
    const reactions = await reactionsFor([row.id]);
    const info = await replyInfoFor([row]);
    const message = shapeMessage(row, reactions.get(row.id), { ...info(row), pinned: true });
    res.json({ message });
  });

  router.delete('/messages/:messageId/pin', requireAuth, async (req, res) => {
    if (!rateLimit(`pin:${req.user.id}`, 30, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel || channel.type !== 'text') return fail(res, 404, 'Message not found.');

    const mine = await membership(channel.guild_id, req.user.id);
    if (!mine || (mine.role !== 'owner' && mine.role !== 'admin')) {
      return fail(res, 403, 'Only the owner and admins can unpin messages.');
    }

    const removed = await run('DELETE FROM message_pins WHERE message_id = $1', [row.id]);
    if (removed > 0) {
      await broadcastChannel(channel.id, channel.guild_id, {
        type: 'message:pin',
        channelId: channel.id,
        messageId: row.id,
        pinned: false,
      });
    }
    res.json({ ok: true });
  });
}
