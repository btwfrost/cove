import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { channelAccess, BITS } from '../../perms.mjs';
import { messageText, plainText } from '../../text.mjs';
import { mediaUrl } from '../../public.mjs';
import { bumpOnce } from '../../metrics.mjs';
import { deliverChannelMentions } from '../../channelDelivery.mjs';
import { take, waitSeconds } from '../../rate.mjs';
import { enforceAutoMod } from '../../automod.mjs';
import { cleanPostTags, storedTags } from '../../forums.mjs';
import { needsScreening } from '../../screening.mjs';

const FORUM_SELECT = `SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_media_id,
       u.is_bot AS author_is_bot,
       COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS shown_name,
       (SELECT count(*)::int FROM messages r WHERE r.parent_id = m.id) AS forum_reply_count,
       COALESCE((SELECT max(r.created_at) FROM messages r WHERE r.parent_id = m.id), m.created_at) AS last_activity_at
  FROM messages m
  JOIN users u ON u.id = m.author_id
  JOIN channels c ON c.id = m.channel_id
  LEFT JOIN guild_members gm ON gm.guild_id = c.guild_id AND gm.user_id = m.author_id`;

/** Forum post lists, new posts and post settings (title, tags, lock, pin). */
export function registerForums(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    channelVisible,
    memberIsTimedOut,
    newMemberPause,
    withMedia,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    MAX_MESSAGE,
    UUID,
  } = ctx;

  async function shapePosts(rows) {
    await withMedia(rows);
    const ids = rows.map((row) => row.id);
    const [reactions, info] = await Promise.all([reactionsFor(ids), replyInfoFor(rows)]);
    return rows.map((row) => {
      const post = shapeMessage(row, reactions.get(row.id), info(row));
      post.replyCount = Number(row.forum_reply_count) || 0;
      post.lastActivityAt = Number(row.last_activity_at) || Number(row.created_at) || null;
      post.forumTitle = row.forum_title ?? null;
      post.forumTags = storedTags(row.forum_tags);
      post.forumLocked = Boolean(row.forum_locked);
      post.forumPinnedAt = row.forum_pinned_at == null ? null : Number(row.forum_pinned_at);
      post.author = {
        id: row.author_id,
        username: row.username,
        displayName: row.shown_name ?? row.display_name,
        avatarColor: row.avatar_color,
        avatarUrl: mediaUrl(row.avatar_media_id),
        isBot: Boolean(row.author_is_bot),
      };
      return post;
    });
  }

  router.get('/channels/:channelId/forum-posts', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel || channel.type !== 'forum') return fail(res, 404, 'Channel not found.');
    const sort = req.query.sort === 'new' ? 'new' : 'active';
    const tag = plainText(req.query.tag, 24);
    const params = [channel.id];
    let tagClause = '';
    if (tag) {
      params.push(tag);
      tagClause = `AND EXISTS (
        SELECT 1 FROM unnest(m.forum_tags) AS t WHERE lower(t) = lower($2)
      )`;
    }
    const order =
      sort === 'new'
        ? 'm.created_at DESC'
        : 'last_activity_at DESC, m.created_at DESC';
    const rows = await all(
      `${FORUM_SELECT}
        WHERE m.channel_id = $1 AND m.parent_id IS NULL
          ${tagClause}
        ORDER BY (m.forum_pinned_at IS NOT NULL) DESC, m.forum_pinned_at DESC NULLS LAST, ${order}
        LIMIT 60`,
      params,
    );
    const posts = await shapePosts(rows);
    res.json({
      posts,
      tags: storedTags(channel.forum_tags),
      sort,
      tag: tag || null,
    });
  });

  router.post('/channels/:channelId/forum-posts', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel || channel.type !== 'forum') return fail(res, 404, 'Channel not found.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    if (await needsScreening(channel.guild_id, req.user.id)) {
      return fail(res, 403, 'Accept the server rules before posting.');
    }
    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);

    const title = plainText(req.body?.title, 100);
    if (title.length < 2) return fail(res, 400, 'Give the post a title.');
    if (/[<>`]/.test(title)) return fail(res, 400, 'Post titles cannot use <, > or backticks.');
    const content = messageText(req.body?.content);
    if (!content) return fail(res, 400, 'Write something for the post.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');
    const checkedTags = cleanPostTags(req.body?.tags, storedTags(channel.forum_tags));
    if (!checkedTags.ok) return fail(res, 400, checkedTags.error);
    const tags = checkedTags.value;

    if (await newMemberPause(channel, req.user)) {
      return fail(res, 429, 'New members wait five seconds between messages.');
    }
    const combined = `${title}\n${content}`;
    if (/@(everyone|here)\b/i.test(combined) && (access.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }
    const verdict = await enforceAutoMod({
      channel,
      user: { ...req.user, is_bot: req.user.isBot === true || req.user.is_bot === true },
      content: combined,
    });
    if (verdict) return fail(res, verdict.status, verdict.error);

    if (!rateLimit(`msg:${req.user.id}`, 12, 10_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const requested = String(req.body?.id ?? '');
    const id = /^[a-zA-Z0-9-]{8,64}$/.test(requested) ? requested : crypto.randomUUID();
    if (await one('SELECT 1 AS sent FROM messages WHERE id = $1', [id])) {
      return fail(res, 409, 'Post already sent.');
    }
    const slowmode = Number(channel.slowmode_seconds ?? 0);
    if (slowmode > 0) {
      const key = `slow:${req.user.id}:${channel.id}`;
      if (!take(key, 1, slowmode * 1000)) {
        return fail(res, 429, `Slow mode: wait ${waitSeconds(key)} s.`);
      }
    }

    const time = now();
    await run(
      `INSERT INTO messages
         (id, channel_id, author_id, content, parent_id, created_at, forum_title, forum_tags)
       VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)`,
      [id, channel.id, req.user.id, content, time, title, tags],
    );
    void bumpOnce('first_message', req.user.id, { lifetime: true });
    const rows = await all(`${FORUM_SELECT} WHERE m.id = $1`, [id]);
    const [post] = await shapePosts(rows);
    await broadcastChannel(channel.id, channel.guild_id, {
      type: 'message:create',
      message: post,
      author: post.author,
    });
    await deliverChannelMentions({
      channel,
      author: {
        id: req.user.id,
        username: req.user.username,
        displayName: post.author.displayName,
      },
      messageId: id,
      content,
      at: time,
    });
    res.status(201).json({ post, message: post });
  });

  router.patch('/messages/:messageId/forum-meta', requireAuth, async (req, res) => {
    if (!rateLimit(`forum-meta:${req.user.id}`, 40, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Forum post not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel || channel.type !== 'forum' || row.parent_id) {
      return fail(res, 404, 'Forum post not found.');
    }
    const hasTitle = typeof req.body?.title === 'string';
    const hasTags = Array.isArray(req.body?.tags);
    const wantsLock = typeof req.body?.locked === 'boolean';
    const wantsPin = typeof req.body?.pinned === 'boolean';
    if (!hasTitle && !hasTags && !wantsLock && !wantsPin) {
      return fail(res, 400, 'Nothing to change.');
    }

    // Check every permission and every field before the first write, so a
    // refused request can never leave a half-changed post behind.
    if (hasTitle || hasTags) {
      if (row.author_id !== req.user.id) {
        return fail(res, 403, 'Only the author can change the post title or tags.');
      }
      if (await memberIsTimedOut(channel, req.user.id)) {
        return fail(res, 403, 'You are timed out in this server.');
      }
      const send = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
      if (!send.ok) return fail(res, send.status, send.error);
    }
    if (wantsLock) {
      const manage = await channelAccess(
        channel.id,
        channel.guild_id,
        req.user.id,
        'manageMessages',
      );
      if (!manage.ok) return fail(res, manage.status, manage.error);
    }
    if (wantsPin) {
      const pin = await channelAccess(channel.id, channel.guild_id, req.user.id, 'pinMessages');
      if (!pin.ok) return fail(res, pin.status, pin.error);
    }

    let nextTitle = null;
    let nextTags = null;
    if (hasTitle) {
      nextTitle = plainText(req.body.title, 100);
      if (nextTitle.length < 2) return fail(res, 400, 'Give the post a title.');
      if (/[<>`]/.test(nextTitle)) {
        return fail(res, 400, 'Post titles cannot use <, > or backticks.');
      }
    }
    if (hasTags) {
      nextTags = cleanPostTags(req.body.tags, storedTags(channel.forum_tags));
      if (!nextTags.ok) return fail(res, 400, nextTags.error);
    }
    if (hasTitle) {
      const verdict = await enforceAutoMod({
        channel,
        user: { ...req.user, is_bot: req.user.isBot === true || req.user.is_bot === true },
        content: `${nextTitle}\n${row.content ?? ''}`,
      });
      if (verdict) return fail(res, verdict.status, verdict.error);
    }

    if (hasTitle) {
      await run('UPDATE messages SET forum_title = $1 WHERE id = $2', [nextTitle, row.id]);
    }
    if (hasTags) {
      await run('UPDATE messages SET forum_tags = $1 WHERE id = $2', [nextTags.value, row.id]);
    }
    if (wantsLock) {
      await run('UPDATE messages SET forum_locked = $1 WHERE id = $2', [
        req.body.locked,
        row.id,
      ]);
    }
    if (wantsPin) {
      await run(
        `UPDATE messages SET forum_pinned_at = $1 WHERE id = $2`,
        [req.body.pinned ? (row.forum_pinned_at ?? now()) : null, row.id],
      );
    }

    const rows = await all(`${FORUM_SELECT} WHERE m.id = $1`, [row.id]);
    const [post] = await shapePosts(rows);
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message: post });
    res.json({ post });
  });
}
