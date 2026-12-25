import crypto from 'node:crypto';
import { saveGif } from '../../gifMedia.mjs';
import { isGifUrl } from '../../gifRules.mjs';
import { take, waitSeconds } from '../../rate.mjs';
import { messageText } from '../../text.mjs';
import { all, one, run } from '../../db.mjs';
import { broadcastChannel } from '../../hub.mjs';
import { channelAccess, channelAccessFlags, BITS } from '../../perms.mjs';
import { bumpOnce } from '../../metrics.mjs';
import { deliverChannelMentions } from '../../channelDelivery.mjs';
import { recentChannelPage, shapeChannelPage } from '../../messagePage.mjs';
import { publicUserFromSession } from '../../public.mjs';
import { enforceAutoMod } from '../../automod.mjs';
import { needsScreening } from '../../screening.mjs';
import {
  autocompleteBotCommand,
  createComponentInteraction,
  invokeBotCommand,
  listCommandsForChannel,
  submitModal,
} from '../../botCommands.mjs';

/** Channel message pages, replies and sending. */
export function registerChannelMessages(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    channelVisible,
    memberIsTimedOut,
    memberWriteState,
    withMedia,
    withPolls,
    MAX_MESSAGE,
    UUID,
    ownsMedia,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    deps,
  } = ctx;

  router.get('/channels/:channelId/messages', requireAuth, async (req, res) => {
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    // Check that this person may see the channel before reading its messages.
    // A hidden channel answers as missing and costs no page read.
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const rows = await recentChannelPage(channel.id, limit, before);
    res.json(await shapeChannelPage(rows, channel, req.user.id, limit, deps));
  });

  // The composer asks this after another admin changes a channel override.
  // It is one permission check, not a whole page of messages.
  router.get('/channels/:channelId/access', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    res.json(await channelAccessFlags(channel.id, channel.guild_id, req.user.id));
  });

  // Slash commands from bots installed in this server.
  router.get('/channels/:channelId/commands', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    res.json({ commands: await listCommandsForChannel(channel) });
  });

  // Choices or live suggestions for one option of a bot command.
  router.post('/channels/:channelId/commands/:name/autocomplete', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const result = await autocompleteBotCommand({
      channel,
      user: req.user,
      name: req.params.name,
      option: req.body?.option,
      query: req.body?.query,
      now,
      rateLimit,
    });
    if (result.error) return fail(res, result.status, result.error);
    res.json({ choices: result.choices });
  });

  // A button click or select pick on a bot message becomes a component interaction.
  router.post('/messages/:messageId/interactions', requireAuth, async (req, res) => {
    const message = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!message) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(message.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const result = await createComponentInteraction({
      message,
      channel,
      user: req.user,
      customId: req.body?.customId,
      values: req.body?.values,
      now,
      rateLimit,
      memberIsTimedOut,
      needsScreening,
    });
    if (result.error) return fail(res, result.status, result.error);
    res.status(result.status).json({
      pending: true,
      interaction: result.interaction,
    });
  });

  // A person sends the modal opened by a bot command or component.
  router.post('/interactions/:interactionId/modal', requireAuth, async (req, res) => {
    const result = await submitModal({
      interactionId: req.params.interactionId,
      user: req.user,
      values: req.body?.values,
      deps: { now, rateLimit, channelVisible, memberIsTimedOut, needsScreening },
    });
    if (result.error) return fail(res, result.status, result.error);
    res.status(result.status).json({ pending: true, interaction: result.interaction });
  });

  // One thread: the parent and its replies, oldest first.
  router.get('/messages/:messageId/replies', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');

    const replies = await all(
      'SELECT * FROM messages WHERE parent_id = $1 ORDER BY created_at ASC LIMIT 100',
      [row.id],
    );
    const allRows = [row, ...replies];
    await withMedia(allRows);
    const reactions = await reactionsFor(allRows.map((entry) => entry.id));
    const info = await replyInfoFor(allRows);
    const parent = shapeMessage(row, reactions.get(row.id), info(row));
    const shapedReplies = replies.map((entry) =>
      shapeMessage(entry, reactions.get(entry.id), info(entry)),
    );
    await withPolls([parent, ...shapedReplies], req.user.id);
    res.json({ parent, replies: shapedReplies });
  });

  router.post('/channels/:channelId/messages', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    if (channel.type !== 'text' && channel.type !== 'forum') {
      return fail(res, 400, 'You can only write in text or forum channels.');
    }
    const state = await memberWriteState(channel, req.user);
    if (state.timedOut) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    if (state.screening) {
      return fail(res, 403, 'Accept the server rules before posting.');
    }

    const replyToRequested = String(req.body?.replyTo ?? '').trim();
    if (channel.type === 'forum' && !replyToRequested) {
      return fail(res, 400, 'Open a forum post to reply.');
    }

    const content = messageText(req.body?.content);
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    // Files may go on their own, with no words. Five at most, in order.
    const rawIds = Array.isArray(req.body?.mediaIds)
      ? req.body.mediaIds
      : req.body?.mediaId
        ? [req.body.mediaId]
        : [];
    if (rawIds.length > 5) return fail(res, 400, 'Send no more than five files.');
    const mediaIds = [];
    for (const value of rawIds) {
      const mediaIn = String(value ?? '');
      if (!UUID.test(mediaIn)) return fail(res, 400, 'That file is not valid.');
      if (mediaIds.includes(mediaIn)) continue;
      if (!(await ownsMedia(mediaIn, req.user.id))) return fail(res, 400, 'That file is not yours.');
      const row = await one('SELECT mime, kind FROM media WHERE id = $1', [mediaIn]);
      const mime = String(row?.mime ?? '');
      const isFile = row?.kind === 'file';
      if (!isFile && !mime.startsWith('image/') && !mime.startsWith('video/')) {
        return fail(res, 415, 'That upload cannot go in a message.');
      }
      mediaIds.push(mediaIn);
    }
    let mediaId = mediaIds[0] ?? null;
    // A GIF from the picker arrives as an address; it becomes a picture below.
    const gifIn = String(req.body?.gif ?? '').trim();
    // A sticker goes on its own. The picture is copied from the server sticker,
    // so the message keeps it even after the sticker is removed.
    const stickerIn = String(req.body?.stickerId ?? '').trim();
    let stickerId = null;
    if (stickerIn) {
      if (!UUID.test(stickerIn)) return fail(res, 400, 'That sticker is not valid.');
      if (!channel.guild_id) return fail(res, 400, 'Stickers only work in server channels.');
      if (content || mediaIds.length || gifIn) {
        return fail(res, 400, 'Send a sticker on its own.');
      }
      const sticker = await one(
        'SELECT id, media_id FROM guild_stickers WHERE id = $1 AND guild_id = $2',
        [stickerIn, channel.guild_id],
      );
      if (!sticker) return fail(res, 400, 'That sticker is not in this server.');
      stickerId = sticker.id;
      mediaId = sticker.media_id;
      mediaIds.push(sticker.media_id);
    }
    if (!content && !mediaId && !gifIn) return fail(res, 400, 'Message is empty.');

    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);

    // A new member of a public server gets a short pause between channel
    // messages. A raid cannot fill a channel before a moderator sees it, and
    // the pause ends on its own. Owners, admins and private servers are not
    // slowed down, because they are not the raid path. The pause is one per
    // server, not one per channel.
    if (
      state.newMember &&
      !rateLimit(`new-member:${req.user.id}:${channel.guild_id}`, 1, 5000)
    ) {
      return fail(res, 429, 'New members wait five seconds between messages.');
    }

    // A made role without the ping bit may not call the whole room.
    if (/@(everyone|here)\b/i.test(content) && (access.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }

    // AutoMod runs before the slow-mode clock, so a blocked message never
    // takes the member's only slot for the next few seconds.
    const verdict = await enforceAutoMod({
      channel,
      user: { ...req.user, is_bot: req.user.isBot === true || req.user.is_bot === true },
      content,
      rules: state.automodRules,
    });
    if (verdict) return fail(res, verdict.status, verdict.error);

    if (!rateLimit(`msg:${req.user.id}`, 12, 10_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }

    // A slash command goes to the bot that registered it, not into chat. A
    // command with files, a sticker or a reply stays a normal message.
    const slash = /^\/([a-z0-9_-]{1,32})(?:\s+([\s\S]*))?$/.exec(content);
    if (slash && !replyToRequested && mediaIds.length === 0 && !gifIn && !stickerId) {
      const result = await invokeBotCommand({
        channel,
        user: req.user,
        name: slash[1],
        options: slash[2] ?? '',
        now,
        rateLimit,
      });
      if (result) {
        if (!result.ok) return fail(res, result.status, result.error);
        return res.status(202).json({ pending: true, interaction: result.interaction });
      }
    }

    const requested = String(req.body?.id ?? '');
    const id = /^[a-zA-Z0-9-]{8,64}$/.test(requested) ? requested : crypto.randomUUID();

    // A reply sticks to a message in the same channel, and only to that.
    let parentId = null;
    let parentAuthorId = null;
    let replyTo = null;
    if (replyToRequested) {
      const parent = await one(
        `SELECT m.id, m.channel_id, m.content, m.author_id, m.parent_id, m.forum_locked, m.sticker_id,
                COALESCE(NULLIF(gm.nickname, ''), u.display_name) AS parent_author_name
           FROM messages m
           LEFT JOIN users u ON u.id = m.author_id
           LEFT JOIN guild_members gm ON gm.guild_id = $2 AND gm.user_id = m.author_id
          WHERE m.id = $1`,
        [replyToRequested, channel.guild_id],
      );
      if (!parent || parent.channel_id !== channel.id) {
        return fail(res, 400, 'You can only reply to a message in this channel.');
      }
      if (channel.type === 'forum') {
        if (parent.parent_id) {
          return fail(res, 400, 'Replies go to a forum post, not another reply.');
        }
        if (parent.forum_locked) return fail(res, 403, 'This forum post is locked.');
      }
      parentId = parent.id;
      parentAuthorId = parent.author_id;
      replyTo = {
        id: parent.id,
        authorName: parent.parent_author_name ?? 'Someone',
        content: String(parent.content || (parent.sticker_id ? 'Sticker' : '')).slice(0, 80),
      };
    }

    // Check the GIF link before taking a slow-mode slot, so a malformed or
    // disallowed address cannot start the wait for the next real message.
    if (gifIn && !mediaId && !isGifUrl(gifIn)) {
      return fail(res, 400, 'That GIF link is not from Giphy.');
    }

    // Slow mode is checked here, after access, timeout, mention, media,
    // duplicate and reply checks, so a refused request does not start the
    // clock or skip the wait by sending only files.
    const slowmode = Number(channel.slowmode_seconds ?? 0);
    // A repeated id in a slow-mode channel or with a GIF must still answer as
    // a duplicate before it takes a slow-mode slot or stores a second GIF.
    if (
      (slowmode > 0 || (gifIn && !mediaId)) &&
      (await one('SELECT 1 AS sent FROM messages WHERE id = $1', [id]))
    ) {
      return fail(res, 409, 'Message already sent.');
    }
    if (slowmode > 0) {
      const key = `slow:${req.user.id}:${channel.id}`;
      if (!take(key, 1, slowmode * 1000)) {
        return fail(res, 429, `Slow mode: wait ${waitSeconds(key)} s.`);
      }
    }

    // A GIF from the picker is fetched once and stored, so the message shows a
    // picture and never the address.
    if (gifIn && !mediaId) {
      if (!rateLimit(`gifmsg:${req.user.id}`, 8, 60_000)) {
        return fail(res, 429, 'Too many GIFs. Wait a moment.');
      }
      const saved = await saveGif(gifIn, req.user.id);
      if (!saved.ok) return fail(res, saved.status, saved.error);
      mediaIds.push(saved.id);
      mediaId = mediaIds[0] ?? saved.id;
    }

    const time = now();
    // The insert is also the duplicate check: a repeated id stores no row.
    const inserted = await run(
      `INSERT INTO messages (id, channel_id, author_id, content, parent_id, created_at, media_id, media_ids, sticker_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [id, channel.id, req.user.id, content, parentId, time, mediaId, mediaIds, stickerId],
    );
    if (inserted === 0) return fail(res, 409, 'Message already sent.');
    // A direct reply is its own inbox alert. The parent author must still see
    // the channel, and a block stops the alert in both directions.
    if (parentId && parentAuthorId && parentAuthorId !== req.user.id) {
      try {
        const view = await channelAccess(
          channel.id,
          channel.guild_id,
          parentAuthorId,
          'viewChannel',
        );
        const blocked = await one(
          `SELECT 1 AS blocked FROM blocks
            WHERE (blocker_id = $1 AND blocked_id = $2)
               OR (blocker_id = $2 AND blocked_id = $1)`,
          [parentAuthorId, req.user.id],
        );
        if (view.ok && !blocked) {
          await run(
            `INSERT INTO reply_alerts
               (id, user_id, message_id, parent_id, channel_id, guild_id, author_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              crypto.randomUUID(),
              parentAuthorId,
              id,
              parentId,
              channel.id,
              channel.guild_id,
              req.user.id,
              time,
            ],
          );
        }
      } catch (error) {
        console.error('[reply] alert', error?.message ?? error);
      }
    }

    // Count the custom emoji this message used, so Server settings can show
    // which ones are worth keeping. A failed count must not fail the send.
    const usedEmoji = [...new Set([...content.matchAll(/:([a-z0-9_]{2,24}):/g)].map((hit) => hit[1]))];
    if (usedEmoji.length) {
      void run(
        'UPDATE guild_emojis SET uses = uses + 1 WHERE guild_id = $1 AND name = ANY($2::text[])',
        [channel.guild_id, usedEmoji],
      ).catch(() => undefined);
    }
    if (stickerId) {
      void run('UPDATE guild_stickers SET uses = uses + 1 WHERE id = $1', [stickerId]).catch(
        () => undefined,
      );
    }
    // The first sent message is the moment an account becomes a participant.
    // The unique key makes this one extra insert, never a second count.
    void bumpOnce('first_message', req.user.id, { lifetime: true });
    // Read the stored type, name and size back, so the sender and everyone
    // else get the same row the next page load gives them.
    const fresh = {
      id,
      channel_id: channel.id,
      author_id: req.user.id,
      content,
      parent_id: parentId,
      created_at: time,
      edited_at: null,
      media_id: mediaId,
      media_ids: mediaIds,
      sticker_id: stickerId,
    };
    await withMedia([fresh]);
    const message = shapeMessage(fresh, [], { replyTo, replyCount: 0 });
    // The message event and the mention rows finish before the sender's answer,
    // so a quick edit or delete can never reach a tab before the create event.
    await Promise.all([
      broadcastChannel(channel.id, channel.guild_id, {
        type: 'message:create',
        message,
        author: publicUserFromSession(req.user),
      }),
      // `@name` reaches a person who has no tab open. The shared helper also
      // writes inbox mention rows for the scheduled path. Plain text returns
      // here without a database read.
      deliverChannelMentions({
        channel,
        author: {
          id: req.user.id,
          username: req.user.username,
          displayName: req.user.displayName,
        },
        messageId: id,
        content,
        at: time,
      }),
    ]);

    res.status(201).json({ message });
  });
}
