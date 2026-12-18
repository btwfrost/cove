import { one, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { messageText } from '../../text.mjs';
import { channelAccess, needsAdminTwoFactor, BITS } from '../../perms.mjs';
import { enforceAutoMod } from '../../automod.mjs';
import { needsScreening } from '../../screening.mjs';

/** The base role and highest made-role position for one member. */
async function memberRank(guildId, userId) {
  const row = await one(
    `SELECT gm.role,
            COALESCE((
              SELECT MAX(r.position)
                FROM guild_member_roles mr
                JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
               WHERE mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id
            ), 0) AS top_role
       FROM guild_members gm
      WHERE gm.guild_id = $1 AND gm.user_id = $2`,
    [guildId, userId],
  );
  return row ? { role: row.role, top: Number(row.top_role) || 0 } : null;
}

/** True when the actor ranks above the target, as Discord's hierarchy does. */
function outranks(actor, target) {
  const base = { owner: 3, admin: 2, member: 1 };
  const mine = base[actor.role] ?? 1;
  const theirs = base[target.role] ?? 1;
  if (mine !== theirs) return mine > theirs;
  return mine === 1 && actor.top > target.top;
}

/** Editing and deleting channel messages. */
export function registerMessageChanges(router, ctx) {
  const {
    requireAuth,
    fail,
    now,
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
    if (channel.guild_id && (await needsScreening(channel.guild_id, req.user.id))) {
      return fail(res, 403, 'Accept the server rules before editing messages.');
    }
    if (channel.type === 'forum' && row.parent_id) {
      const parent = await one('SELECT forum_locked FROM messages WHERE id = $1', [row.parent_id]);
      if (parent?.forum_locked) return fail(res, 403, 'This forum post is locked.');
    }

    const content = messageText(req.body?.content);
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');
    if (/@(everyone|here)\b/i.test(content) && (canSend.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }
    // Editing must not bypass AutoMod. The edited words are checked against
    // the same rules as a new message before anything is written.
    const verdict = await enforceAutoMod({
      channel,
      user: { ...req.user, is_bot: req.user.isBot === true || req.user.is_bot === true },
      content,
    });
    if (verdict) return fail(res, verdict.status, verdict.error);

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
    const isOwn = row.author_id === req.user.id;
    if (!isOwn) {
      const canManage = await channelAccess(
        channel.id,
        channel.guild_id,
        req.user.id,
        'manageMessages',
      );
      if (!canManage.ok) return fail(res, 403, 'You cannot delete this message.');
      const blocked = await needsAdminTwoFactor(channel.guild_id, canManage, req.user);
      if (blocked) return fail(res, 403, blocked);
      const [actor, target] = await Promise.all([
        memberRank(channel.guild_id, req.user.id),
        memberRank(channel.guild_id, row.author_id),
      ]);
      if (target && (!actor || !outranks(actor, target))) {
        return fail(
          res,
          403,
          target.role === 'owner'
            ? 'The owner’s messages cannot be deleted.'
            : 'You cannot delete a message from someone with an equal or higher role.',
        );
      }
    }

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
