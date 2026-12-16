import { one, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { messageText } from '../../text.mjs';
import { channelAccess, BITS } from '../../perms.mjs';

/** Editing and deleting channel messages. */
export function registerMessageChanges(router, ctx) {
  const {
    requireAuth,
    fail,
    now,
    membership,
    channelVisible,
    memberIsTimedOut,
    withMedia,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    MAX_MESSAGE,
  } = ctx;

  router.patch('/messages/:messageId', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    if (row.author_id !== req.user.id)
      return fail(res, 403, 'You can only edit your own messages.');

    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    if (await one('SELECT 1 AS ok FROM polls WHERE message_id = $1', [row.id])) {
      return fail(res, 400, 'Polls cannot be edited.');
    }
    // Losing send rights must also stop edits, or a muted member can rewrite
    // old text into anything.
    const canSend = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    if (!canSend.ok) return fail(res, 403, 'You cannot send messages here.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }

    const content = messageText(req.body?.content);
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');
    if (/@(everyone|here)\b/i.test(content) && (canSend.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }

    const edited = now();
    await run('UPDATE messages SET content = $1, edited_at = $2 WHERE id = $3', [
      content,
      edited,
      row.id,
    ]);
    await withMedia([row]);
    const reactions = await reactionsFor([row.id]);
    const info = await replyInfoFor([row]);
    await withMedia([row]);
    const message = shapeMessage(
      { ...row, content, edited_at: edited },
      reactions.get(row.id),
      info(row),
    );
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message });
    res.json({ message });
  });

  router.delete('/messages/:messageId', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const mine = await membership(channel.guild_id, req.user.id);
    const canDelete =
      row.author_id === req.user.id || (mine && (mine.role === 'owner' || mine.role === 'admin'));
    if (!canDelete) return fail(res, 403, 'You cannot delete this message.');

    await run('DELETE FROM messages WHERE id = $1', [row.id]);
    // A deleted message must not leave an unread badge behind on a channel that
    // is not open. The newest time left in the channel travels with the news.
    const newest = await one(
      'SELECT COALESCE(max(created_at), 0) AS at FROM messages WHERE channel_id = $1',
      [row.channel_id],
    );
    await broadcastChannel(row.channel_id, channel.guild_id, {
      type: 'message:delete',
      messageId: row.id,
      channelId: row.channel_id,
      latestAt: Number(newest?.at ?? 0),
    });
    res.json({ ok: true });
  });
}
