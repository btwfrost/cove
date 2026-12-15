import crypto from 'node:crypto';
import { saveGif } from '../gifMedia.mjs';
import { isGifUrl } from '../gifRules.mjs';
import { take, waitSeconds } from '../rate.mjs';
import { messageText, plainText } from '../text.mjs';
import { AVATAR_COLORS, all, one, pickColor, run, tx } from '../db.mjs';
import {
  DUMMY_HASH,
  createSession,
  createUser,
  destroySession,
  readToken,
  requireAuth,
  setSessionCookie,
  clearSessionCookie,
  userByToken,
  verifyPassword,
} from '../auth.mjs';
import { broadcastChannel, broadcastGuild, hasSockets, sendToPeers, sendToUser } from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { cachedIceServers } from '../rtc.mjs';
import { turnstileEnabled, turnstileSiteKey, verifyTurnstile } from '../turnstile.mjs';
import {
  areFriends,
  friendList,
  friendshipBetween,
  relationFor,
  requestsFor,
} from '../friends.mjs';
import {
  dmForUser,
  dmList,
  dmPayload,
  openDm,
  otherMember,
  recentDmMessages,
  shapeDmMessage,
} from '../dm.mjs';
import { mediaUrl, publicUser, publicUserFromSession } from '../public.mjs';
import { planSearchDays } from '../billing.mjs';
import { bumpOnce } from '../metrics.mjs';
import { notificationLevel } from '../notifyPrefs.mjs';
import {
  NAME_POLICY,
  cleanChannelName,
  cleanDisplayName,
  cleanGuildName,
  cleanRoleName,
  cleanUsername,
  cleanVoiceName,
} from '../names.mjs';
import {
  BITS,
  CUSTOM_PERMISSIONS,
  ROLE_ADMIN,
  ROLE_MEMBER,
  ROLE_OWNER,
  assignableRole,
  baseBits,
  bitsFromNames,
  guildAccess,
  channelAccess,
  viewableChannelIds,
  namesFromBits,
  permissionsFor,
  forgetPermissions,
} from '../perms.mjs';
import {
  generateSecret,
  hashRecovery,
  otpauthUrl,
  recoveryCodes,
  takeRecovery,
  verifyTotp,
} from '../totp.mjs';


/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addMessageRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    mediaTypes,
    contactText,
    ownsMedia,
    roleColor,
    parsePermissions,
    shapeRole,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
    memberTimeout,
    channelFor,
    acceptSecondFactor,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    guildPayload,
    newInvite,
    createGuildFor,
    MAX_MESSAGE,
    MAX_IMAGE,
    UUID,
    IMAGE_KINDS,
    CONTACT_TOPICS,
    MAX_NOTE,
    REPORT_REASONS,
  } = deps;

  /** A channel the member may look at, or null. Channel overrides decide this. */
  async function channelVisible(channelId, userId) {
    const channel = await channelFor(channelId, userId);
    if (!channel) return null;
    const seen = await channelAccess(channel.id, channel.guild_id, userId, 'viewChannel');
    return seen.ok ? channel : null;
  }

  /** A timeout blocks writing, reacting, typing and voice, but never reading. */
  async function memberIsTimedOut(channel, userId) {
    return (await memberTimeout(channel.guild_id, userId)) > now();
  }

  /** New members of a public server wait five seconds between messages. */
  async function newMemberPause(channel, user) {
    if (user.isBot === true) return false;
    const joined = await one(
      `SELECT gm.joined_at, gm.role, g.listed
         FROM guild_members gm JOIN guilds g ON g.id = gm.guild_id
        WHERE gm.guild_id = $1 AND gm.user_id = $2`,
      [channel.guild_id, user.id],
    );
    return (
      joined?.listed === true &&
      joined.role === 'member' &&
      now() - Number(joined.joined_at) < 15 * 60_000 &&
      !rateLimit(`new-member:${user.id}:${channel.guild_id}`, 1, 5000)
    );
  }

  /* --------------------------------------------------------------- messages */

  /** Adds every file on each row, in order, so a row can draw them. */
  async function withMedia(rows) {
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
  async function pollsFor(messageIds, viewerId) {
    const map = new Map();
    if (!messageIds.length) return map;
    const rows = await all('SELECT * FROM polls WHERE message_id = ANY($1::text[])', [messageIds]);
    if (!rows.length) return map;
    const ids = rows.map((row) => row.message_id);
    const counts = await all(
      `SELECT message_id, option_index, count(*)::int AS n
         FROM poll_votes WHERE message_id = ANY($1::text[])
        GROUP BY message_id, option_index`,
      [ids],
    );
    const mine = viewerId
      ? await all(
          'SELECT message_id, option_index FROM poll_votes WHERE message_id = ANY($1::text[]) AND user_id = $2',
          [ids, viewerId],
        )
      : [];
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
        closed: Boolean(row.expires_at != null && Number(row.expires_at) <= now()),
      });
    }
    return map;
  }

  /** Adds poll results to already-shaped messages that have a poll. */
  async function withPolls(messages, viewerId) {
    const polls = await pollsFor(
      messages.map((message) => message.id),
      viewerId,
    );
    for (const message of messages) {
      const poll = polls.get(message.id);
      if (poll) message.poll = poll;
    }
    return messages;
  }

  router.get('/channels/:channelId/messages', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);

    const rows =
      Number.isFinite(before) && before > 0
        ? await all(
            'SELECT * FROM messages WHERE channel_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT $3',
            [channel.id, before, limit],
          )
        : await all(
            'SELECT * FROM messages WHERE channel_id = $1 ORDER BY created_at DESC LIMIT $2',
            [channel.id, limit],
          );

    rows.reverse();
    const ids = rows.map((row) => row.id);
    // These answers do not need each other. One wait is shorter than four on a
    // database across the network, which is what a channel switch feels like.
    const [, reactions, info, sendAccess] = await Promise.all([
      withMedia(rows),
      reactionsFor(ids),
      replyInfoFor(rows),
      // The open channel needs this before it draws the box, so a read-only
      // channel shows a lock instead of a box that refuses the send.
      channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages'),
    ]);
    const shaped = rows.map((row) => shapeMessage(row, reactions.get(row.id), info(row)));
    await withPolls(shaped, req.user.id);
    res.json({
      messages: shaped,
      hasMore: rows.length === limit,
      canSend: sendAccess.ok,
    });
  });

  // The composer asks this after another admin changes a channel override.
  // It is one permission check, not a whole page of messages.
  router.get('/channels/:channelId/access', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const send = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    res.json({ canSend: send.ok });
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
    if (channel.type !== 'text') return fail(res, 400, 'You can only write in text channels.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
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
    if (!content && !mediaId && !gifIn) return fail(res, 400, 'Message is empty.');

    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);

    // A new member of a public server gets a short pause between channel
    // messages. A raid cannot fill a channel before a moderator sees it, and
    // the pause ends on its own. Owners, admins and private servers are not
    // slowed down, because they are not the raid path. The pause is one per
    // server, not one per channel.
    if (await newMemberPause(channel, req.user)) {
      return fail(res, 429, 'New members wait five seconds between messages.');
    }

    // A made role without the ping bit may not call the whole room.
    if (/@(everyone|here)\b/i.test(content) && (access.bits & BITS.mentionEveryone) === 0) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }

    if (!rateLimit(`msg:${req.user.id}`, 12, 10_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }

    const requested = String(req.body?.id ?? '');
    const id = /^[a-zA-Z0-9-]{8,64}$/.test(requested) ? requested : crypto.randomUUID();
    if (await one('SELECT 1 AS sent FROM messages WHERE id = $1', [id])) {
      return fail(res, 409, 'Message already sent.');
    }

    // A reply sticks to a message in the same channel, and only to that.
    let parentId = null;
    let parentAuthorId = null;
    let replyTo = null;
    const replyToRequested = String(req.body?.replyTo ?? '').trim();
    if (replyToRequested) {
      const parent = await one('SELECT id, channel_id, content, author_id FROM messages WHERE id = $1', [
        replyToRequested,
      ]);
      if (!parent || parent.channel_id !== channel.id) {
        return fail(res, 400, 'You can only reply to a message in this channel.');
      }
      const parentAuthor = await one('SELECT display_name FROM users WHERE id = $1', [parent.author_id]);
      parentId = parent.id;
      parentAuthorId = parent.author_id;
      replyTo = {
        id: parent.id,
        authorName: parentAuthor?.display_name ?? 'Someone',
        content: String(parent.content).slice(0, 80),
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
    await run(
      'INSERT INTO messages (id, channel_id, author_id, content, parent_id, created_at, media_id, media_ids) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [id, channel.id, req.user.id, content, parentId, time, mediaId, mediaIds],
    );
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
    };
    await withMedia([fresh]);
    const message = shapeMessage(fresh, [], { replyTo, replyCount: 0 });
    await broadcastChannel(channel.id, channel.guild_id, {
      type: 'message:create',
      message,
      author: publicUserFromSession(req.user),
    });

    // `@name` reaches a person who has no tab open. One push per person per
    // message, never to the author, and `@everyone` is not a person.
    const handles = [
      ...new Set(
        [...content.matchAll(/@([a-zA-Z0-9_.-]{2,32})/g)]
          .map((match) => match[1].toLowerCase())
          .filter((name) => name !== 'everyone' && name !== 'here'),
      ),
    ];
    if (handles.length > 0) {
      const candidates = await all(
        `SELECT u.id
           FROM guild_members gm
           JOIN users u ON u.id = gm.user_id
          WHERE gm.guild_id = $1
            AND lower(u.username) = ANY($2)
            AND u.id <> $3
            -- A blocked person must not ring the phone of the person who blocked
            -- them, even in a shared server.
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
               WHERE (b.blocker_id = u.id AND b.blocked_id = $3)
                  OR (b.blocker_id = $3 AND b.blocked_id = u.id)
            )`,
        [channel.guild_id, handles, req.user.id],
      );
      // A name in a hidden channel is not a mention for someone who cannot see
      // that channel. Filter before the row and before any push, or the push
      // text would carry private-channel content out of the room.
      const people = [];
      for (const person of candidates) {
        const view = await channelAccess(channel.id, channel.guild_id, person.id, 'viewChannel');
        if (view.ok) people.push(person);
      }
      if (people.length > 0) {
        // One row per mentioned person, written with one statement. The inbox
        // reads these rows, so it never walks the message text again.
        await run(
          `INSERT INTO mentions (id, user_id, message_id, channel_id, guild_id, author_id, created_at)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[])
           ON CONFLICT (id) DO NOTHING`,
          [
            people.map(() => crypto.randomUUID()),
            people.map((person) => person.id),
            people.map(() => id),
            people.map(() => channel.id),
            people.map(() => channel.guild_id),
            people.map(() => req.user.id),
            people.map(() => time),
          ],
        ).catch((error) => console.error('[mention] row', error.message));
      }
      for (const person of people) {
        // A server or channel set to "none" sends no phone notice. The mention
        // still appears in the inbox, so the person can read it later.
        if ((await notificationLevel(person.id, channel.guild_id, channel.id)) === 'none') {
          continue;
        }
        if (hasSockets(person.id)) continue;
        // One line per mention, so an operator can see the push was tried.
        void notifyUser(person.id, {
          title: req.user.displayName || req.user.username,
          body: content ? content.slice(0, 80) : 'Sent a file.',
          url: `/g/${channel.guild_id}/${channel.id}`,
          tag: `mention-${id}`,
        }).then((sent) => console.log(`[mention] ${person.id} push sent to ${sent}`));
      }
    }

    res.status(201).json({ message });
  });

  // A poll is one message with a question and 2 to 10 answers. The message
  // text is the question, so search, replies and the inbox can show it.
  router.post('/channels/:channelId/polls', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    if (channel.type !== 'text') return fail(res, 400, 'Polls only work in text channels.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);
    if (await newMemberPause(channel, req.user)) {
      return fail(res, 429, 'New members wait five seconds between messages.');
    }

    const question = messageText(req.body?.question ?? '');
    if (!question) return fail(res, 400, 'Write a poll question.');
    if (question.length > 300) return fail(res, 400, 'Keep the question under 300 characters.');
    if (
      /@(everyone|here)\b/i.test(question) &&
      (access.bits & BITS.mentionEveryone) === 0
    ) {
      return fail(res, 403, 'You cannot ping everyone in this server.');
    }
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];
    if (rawOptions.length < 2 || rawOptions.length > 10) {
      return fail(res, 400, 'Add 2 to 10 answers.');
    }
    const options = [];
    for (const value of rawOptions) {
      const text = messageText(typeof value === 'string' ? value : value?.text ?? '');
      if (!text) return fail(res, 400, 'Each answer needs text.');
      if (text.length > 55) return fail(res, 400, 'Keep each answer under 55 characters.');
      if (options.some((existing) => existing.toLowerCase() === text.toLowerCase())) {
        return fail(res, 400, 'Answers must be different.');
      }
      options.push(text);
    }
    const durationHours = Number(req.body?.durationHours ?? 24);
    if (![0, 1, 24, 72, 168].includes(durationHours)) {
      return fail(res, 400, 'Pick a poll length from 1 hour to 1 week.');
    }
    if (!rateLimit(`msg:${req.user.id}`, 12, 10_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const slowmode = Number(channel.slowmode_seconds ?? 0);
    if (slowmode > 0) {
      const key = `slow:${req.user.id}:${channel.id}`;
      if (!take(key, 1, slowmode * 1000)) {
        return fail(res, 429, `Slow mode: wait ${waitSeconds(key)} s.`);
      }
    }

    const id = crypto.randomUUID();
    const time = now();
    const expiresAt = durationHours > 0 ? time + durationHours * 3_600_000 : null;
    await tx(async (client) => {
      await client.query(
        'INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)',
        [id, channel.id, req.user.id, question, time],
      );
      await client.query(
        'INSERT INTO polls (message_id, question, options, expires_at, created_at) VALUES ($1, $2, $3::jsonb, $4, $5)',
        [id, question, JSON.stringify(options), expiresAt, time],
      );
    });
    void bumpOnce('first_message', req.user.id, { lifetime: true });
    const fresh = {
      id,
      channel_id: channel.id,
      author_id: req.user.id,
      content: question,
      parent_id: null,
      created_at: time,
      edited_at: null,
      media_id: null,
      media_ids: null,
    };
    const message = shapeMessage(fresh, [], { replyTo: null, replyCount: 0 });
    message.poll = {
      question,
      options: options.map((text) => ({ text, votes: 0 })),
      totalVotes: 0,
      myVote: null,
      expiresAt,
      closed: false,
    };
    await broadcastChannel(channel.id, channel.guild_id, {
      type: 'message:create',
      message,
      author: publicUserFromSession(req.user),
    });
    res.status(201).json({ message });
  });

  // One vote per person. Sending the same answer again removes the vote;
  // picking another answer moves it.
  router.post('/messages/:messageId/poll/vote', requireAuth, async (req, res) => {
    if (!rateLimit(`poll:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const row = await one(
      `SELECT m.id, m.channel_id, p.question, p.options, p.expires_at
         FROM messages m JOIN polls p ON p.message_id = m.id
        WHERE m.id = $1`,
      [req.params.messageId],
    );
    if (!row) return fail(res, 404, 'Poll not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Poll not found.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'addReactions');
    if (!access.ok) return fail(res, access.status, access.error);
    const optionIndex = Number(req.body?.optionIndex);
    const optionCount = Array.isArray(row.options) ? row.options.length : 0;
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= optionCount) {
      return fail(res, 400, 'Pick an answer.');
    }
    if (row.expires_at != null && Number(row.expires_at) <= now()) {
      return fail(res, 400, 'This poll has closed.');
    }
    if (req.body?.remove === true) {
      await run('DELETE FROM poll_votes WHERE message_id = $1 AND user_id = $2', [
        row.id,
        req.user.id,
      ]);
    } else {
      await run(
        `INSERT INTO poll_votes (message_id, user_id, option_index, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (message_id, user_id)
         DO UPDATE SET option_index = EXCLUDED.option_index, created_at = EXCLUDED.created_at`,
        [row.id, req.user.id, optionIndex, now()],
      );
    }
    const fullRow = await one('SELECT * FROM messages WHERE id = $1', [row.id]);
    await withMedia([fullRow]);
    const reactions = await reactionsFor([fullRow.id]);
    const info = await replyInfoFor([fullRow]);
    const message = shapeMessage(fullRow, reactions.get(fullRow.id), info(fullRow));
    const poll = (await pollsFor([fullRow.id], req.user.id)).get(fullRow.id);
    if (poll) message.poll = poll;
    if (message.poll) {
      // Other people's screens must not learn this voter's choice. They keep
      // their own vote and merge the new counts from this event.
      const { myVote: _privateVote, ...publicPoll } = message.poll;
      await broadcastChannel(channel.id, channel.guild_id, {
        type: 'message:update',
        message: { ...message, poll: publicPoll },
      });
      // Only this voter's own sessions learn which answer they picked, so a
      // second open tab stays in step without showing the choice to anyone else.
      sendToUser(req.user.id, { type: 'message:update', message });
    }
    res.json({ message });
  });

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

  router.post('/messages/:messageId/reactions', requireAuth, async (req, res) => {
    if (!rateLimit(`react:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }

    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'addReactions');
    if (!access.ok) return fail(res, access.status, access.error);

    const emoji = String(req.body?.emoji ?? '').slice(0, 8);
    if (!emoji) return fail(res, 400, 'Pick an emoji.');

    const existing = await one(
      'SELECT 1 AS mine FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3',
      [row.id, req.user.id, emoji],
    );
    if (existing) {
      await run('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3', [
        row.id,
        req.user.id,
        emoji,
      ]);
    } else {
      await run(
        'INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4)',
        [row.id, req.user.id, emoji, now()],
      );
    }

    // A configured emoji grants its made role, and removing it takes the role
    // back. The role check joins the server, so a stale row cannot grant a role
    // from another server.
    const config = await one(
      `SELECT r.id, r.name
         FROM reaction_roles rr
         JOIN guild_roles r ON r.id = rr.role_id AND r.guild_id = rr.guild_id
        WHERE rr.message_id = $1 AND rr.emoji = $2 AND rr.guild_id = $3`,
      [row.id, emoji, channel.guild_id],
    );
    if (config) {
      if (existing) {
        await run(
          'DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3',
          [channel.guild_id, req.user.id, config.id],
        );
      } else {
        await run(
          'INSERT INTO guild_member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [channel.guild_id, req.user.id, config.id],
        );
      }
      forgetPermissions();
      await broadcastGuild(channel.guild_id, {
        type: 'guild:members',
        guildId: channel.guild_id,
        roleChange: true,
        userId: req.user.id,
      });
    }

    await withMedia([row]);
    const reactions = await reactionsFor([row.id]);
    const info = await replyInfoFor([row]);
    const message = shapeMessage(row, reactions.get(row.id), info(row));
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message });
    res.json({ message, role: config, granted: Boolean(config && !existing) });
  });

  /* -------------------------------------------------------- reaction roles */

  const reactionRoleShape = (entry) => ({
    messageId: entry.message_id,
    emoji: entry.emoji,
    roleId: entry.role_id,
    roleName: entry.name,
    roleColor: entry.color,
  });

  // Members can read which emoji gives which role. It is a signpost, not a
  // secret: anyone can see the role on the member list anyway.
  router.get('/channels/:channelId/reaction-roles', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const rows = await all(
      `SELECT rr.message_id, rr.emoji, rr.role_id, r.name, r.color
         FROM reaction_roles rr
         JOIN guild_roles r ON r.id = rr.role_id
         JOIN messages m ON m.id = rr.message_id
        WHERE rr.guild_id = $1 AND m.channel_id = $2
        ORDER BY m.created_at ASC`,
      [channel.guild_id, channel.id],
    );
    res.json({ roles: rows.map(reactionRoleShape) });
  });

  router.get('/messages/:messageId/reaction-roles', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const rows = await all(
      `SELECT rr.message_id, rr.emoji, rr.role_id, r.name, r.color
         FROM reaction_roles rr
         JOIN guild_roles r ON r.id = rr.role_id
        WHERE rr.message_id = $1 AND rr.guild_id = $2`,
      [row.id, channel.guild_id],
    );
    res.json({ roles: rows.map(reactionRoleShape) });
  });

  router.put('/messages/:messageId/reaction-roles', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);

    const emoji = String(req.body?.emoji ?? '').trim().slice(0, 8);
    if (!emoji) return fail(res, 400, 'Pick an emoji.');
    const role = await one(
      'SELECT id, name, color, permissions, position FROM guild_roles WHERE id = $1 AND guild_id = $2',
      [String(req.body?.roleId ?? ''), channel.guild_id],
    );
    if (!role) return fail(res, 404, 'That role is not in this server.');

    await run(
      `INSERT INTO reaction_roles (message_id, guild_id, emoji, role_id, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (message_id, emoji)
       DO UPDATE SET role_id = EXCLUDED.role_id, guild_id = EXCLUDED.guild_id`,
      [row.id, channel.guild_id, emoji, role.id, now()],
    );
    // Put the emoji under the message, so people can see and press it.
    await run(
      'INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [row.id, req.user.id, emoji, now()],
    );

    await withMedia([row]);
    const reactions = await reactionsFor([row.id]);
    const info = await replyInfoFor([row]);
    const message = shapeMessage(row, reactions.get(row.id), info(row));
    await broadcastChannel(channel.id, channel.guild_id, { type: 'message:update', message });
    res.json({ ok: true, role });
  });

  router.delete('/messages/:messageId/reaction-roles/:emoji', requireAuth, async (req, res) => {
    const row = await one('SELECT * FROM messages WHERE id = $1', [req.params.messageId]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');
    const access = await guildAccess(channel.guild_id, req.user.id, 'manageRoles');
    if (!access.ok) return fail(res, access.status, access.error);
    await run('DELETE FROM reaction_roles WHERE message_id = $1 AND emoji = $2', [
      row.id,
      String(req.params.emoji ?? '').slice(0, 8),
    ]);
    res.json({ ok: true });
  });

  /* ---------------------------------------------------------------- pins */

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

  /* --------------------------------------------------------------- saved */

  // A private bookmark. Only the person who saved it can read it, and it
  // follows the message: a deleted message leaves the list too.
  const MAX_SAVED = 200;

  // The limit is one number for the whole account. A channel save and a
  // direct message save both use it, so the two lists cannot grow to 400.
  async function savedCount(userId) {
    const row = await one(
      `SELECT (SELECT count(*) FROM saved_messages WHERE user_id = $1)
            + (SELECT count(*) FROM saved_dm_messages WHERE user_id = $1) AS n`,
      [userId],
    );
    return Number(row?.n ?? 0);
  }

  // A direct message has no channel or server, so it gets its own table and
  // its own bookmark routes. Both lists arrive as one sorted list.
  router.get('/saved', requireAuth, async (req, res) => {
    const [rows, dmRows] = await Promise.all([
      all(
        `SELECT s.saved_at, m.id, m.channel_id, m.author_id, m.content, m.created_at,
                m.media_id, m.media_ids,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.display_name, u.avatar_color, u.avatar_media_id
           FROM saved_messages s
           JOIN messages m ON m.id = s.message_id
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
          WHERE s.user_id = $1
          ORDER BY s.saved_at DESC
          LIMIT $2`,
        [req.user.id, MAX_SAVED],
      ),
      all(
        `SELECT s.saved_at, m.id, m.dm_id, m.author_id, m.content, m.created_at,
                m.media_id, m.media_ids,
                u.display_name, u.avatar_color, u.avatar_media_id,
                COALESCE(
                  NULLIF(d.name, ''),
                  CASE WHEN d.is_group THEN (
                    SELECT string_agg(u2.display_name, ', ' ORDER BY m2.joined_at)
                      FROM dm_members m2 JOIN users u2 ON u2.id = m2.user_id
                     WHERE m2.dm_id = d.id
                  ) ELSE peer.display_name END,
                  'Group'
                ) AS peer_name
           FROM saved_dm_messages s
           JOIN dm_messages m ON m.id = s.dm_message_id
           JOIN dms d ON d.id = m.dm_id
           JOIN users u ON u.id = m.author_id
           LEFT JOIN users peer ON NOT d.is_group
             AND peer.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
          WHERE s.user_id = $1
            AND (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $1)
                 OR d.user_a = $1 OR d.user_b = $1)
          ORDER BY s.saved_at DESC
          LIMIT $2`,
        [req.user.id, MAX_SAVED],
      ),
    ]);
    await withMedia([...rows, ...dmRows]);
    // A channel can become private after a message is saved. The list must not
    // show words the person may no longer read.
    const visible = new Set();
    await Promise.all(
      [...new Set(rows.map((row) => row.channel_id))].map(async (channelId) => {
        if (await channelVisible(channelId, req.user.id)) visible.add(channelId);
      }),
    );
    const channelSaved = rows
      .filter((row) => visible.has(row.channel_id))
      .map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        dmName: null,
        authorId: row.author_id,
        authorName: row.display_name,
        authorColor: row.avatar_color,
        authorAvatarUrl: mediaUrl(row.avatar_media_id),
        content: row.content,
        attachments: row.media_items ?? [],
        createdAt: row.created_at,
        savedAt: row.saved_at,
      }));
    const dmSaved = dmRows.map((row) => ({
      id: row.id,
      channelId: null,
      channelName: null,
      guildId: null,
      guildName: null,
      dmId: row.dm_id,
      dmName: row.peer_name,
      authorId: row.author_id,
      authorName: row.display_name,
      authorColor: row.avatar_color,
      authorAvatarUrl: mediaUrl(row.avatar_media_id),
      content: row.content,
      attachments: row.media_items ?? [],
      createdAt: row.created_at,
      savedAt: row.saved_at,
    }));
    res.json({
      saved: [...channelSaved, ...dmSaved]
        .sort((a, b) => b.savedAt - a.savedAt)
        .slice(0, MAX_SAVED),
    });
  });

  router.put('/messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT id, channel_id FROM messages WHERE id = $1', [
      req.params.messageId,
    ]);
    if (!row) return fail(res, 404, 'Message not found.');
    const channel = await channelVisible(row.channel_id, req.user.id);
    if (!channel) return fail(res, 404, 'Message not found.');

    const existing = await one(
      'SELECT 1 AS ok FROM saved_messages WHERE user_id = $1 AND message_id = $2',
      [req.user.id, row.id],
    );
    const savedAt = now();
    if (!existing) {
      if ((await savedCount(req.user.id)) >= MAX_SAVED) {
        return fail(res, 400, `You can save ${MAX_SAVED} messages. Remove one first.`);
      }
      await run(
        'INSERT INTO saved_messages (user_id, message_id, saved_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [req.user.id, row.id, savedAt],
      );
    }
    res.json({ ok: true, savedAt, alreadySaved: Boolean(existing) });
  });

  router.delete('/messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    await run('DELETE FROM saved_messages WHERE user_id = $1 AND message_id = $2', [
      req.user.id,
      req.params.messageId,
    ]);
    res.json({ ok: true });
  });

  router.put('/dm-messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    const row = await one('SELECT id, dm_id FROM dm_messages WHERE id = $1', [
      req.params.messageId,
    ]);
    if (!row || !(await dmForUser(row.dm_id, req.user.id))) {
      return fail(res, 404, 'Message not found.');
    }
    const existing = await one(
      'SELECT 1 AS ok FROM saved_dm_messages WHERE user_id = $1 AND dm_message_id = $2',
      [req.user.id, row.id],
    );
    const savedAt = now();
    if (!existing) {
      if ((await savedCount(req.user.id)) >= MAX_SAVED) {
        return fail(res, 400, `You can save ${MAX_SAVED} messages. Remove one first.`);
      }
      await run(
        `INSERT INTO saved_dm_messages (user_id, dm_message_id, saved_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [req.user.id, row.id, savedAt],
      );
    }
    res.json({ ok: true, savedAt, alreadySaved: Boolean(existing) });
  });

  router.delete('/dm-messages/:messageId/save', requireAuth, async (req, res) => {
    if (!rateLimit(`saved:${req.user.id}`, 60, 60_000)) return fail(res, 429, 'Slow down a moment.');
    await run('DELETE FROM saved_dm_messages WHERE user_id = $1 AND dm_message_id = $2', [
      req.user.id,
      req.params.messageId,
    ]);
    res.json({ ok: true });
  });

  router.post('/channels/:channelId/read', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    const at = Number(req.body?.at) || now();
    await run(
      `INSERT INTO reads (user_id, channel_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, channel_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
      [req.user.id, channel.id, at],
    );
    res.json({ ok: true });
  });

  router.post('/channels/:channelId/typing', requireAuth, async (req, res) => {
    if (!rateLimit(`typing:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    await broadcastChannel(
      channel.id,
      channel.guild_id,
      {
        type: 'typing',
        channelId: channel.id,
        userId: req.user.id,
        displayName: req.user.displayName,
      },
      req.user.id,
    );
    res.json({ ok: true });
  });

  router.get('/search/messages', requireAuth, async (req, res) => {
    if (!rateLimit(`messagesearch:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const q = plainText(req.query.q, 80);
    if (q.length < 2) return fail(res, 400, 'Type at least two letters.');

    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    // Free reads one year, Plus three years, Pro every message. Zero means no
    // lower bound, so the same query serves all three.
    const planDays = planSearchDays(req.user.plan);
    const since = planDays > 0 ? Date.now() - planDays * 24 * 60 * 60 * 1000 : 0;

    // A search inside one channel only reads that channel, and only when the
    // caller may read it at all.
    let onlyChannel = null;
    const askedChannel = String(req.query.channelId ?? '').trim();
    if (askedChannel) {
      onlyChannel = await channelVisible(askedChannel, req.user.id);
      if (!onlyChannel) return fail(res, 404, 'Channel not found.');
    }

    if (onlyChannel) {
      const rows = await all(
        `SELECT m.id, m.content, m.created_at, m.channel_id,
                c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           JOIN guilds g ON g.id = c.guild_id
           JOIN users u ON u.id = m.author_id
          WHERE m.channel_id = $1
            AND m.content ILIKE $2 ESCAPE '\\'
            AND m.created_at > $3
          ORDER BY m.created_at DESC
          LIMIT 30`,
        [onlyChannel.id, pattern, since],
      );
      const found = rows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      }));
      res.json({ results: found, channelId: onlyChannel.id });
      return;
    }

    // Build the set of channels this person may see BEFORE the limit, so a
    // hidden channel cannot push visible matches out of the 30 results.
    const memberships = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [
      req.user.id,
    ]);
    const visibleIds = [];
    for (const entry of memberships) {
      const channelRows = await all(
        "SELECT id FROM channels WHERE guild_id = $1 AND type = 'text'",
        [entry.guild_id],
      );
      const seen = await viewableChannelIds(
        channelRows.map((row) => row.id),
        entry.guild_id,
        req.user.id,
      );
      for (const id of seen) visibleIds.push(id);
    }
    const guildRows = visibleIds.length
      ? await all(
          `SELECT m.id, m.content, m.created_at, m.channel_id,
                  c.name AS channel_name, g.id AS guild_id, g.name AS guild_name,
                  u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
             FROM messages m
             JOIN channels c ON c.id = m.channel_id
             JOIN guilds g ON g.id = c.guild_id
             JOIN users u ON u.id = m.author_id
            WHERE m.channel_id = ANY($3::text[])
              AND m.content ILIKE $1 ESCAPE '\\'
              AND m.created_at > $2
            ORDER BY m.created_at DESC
            LIMIT 60`,
          [pattern, since, visibleIds],
        )
      : [];

    const dmRows = await all(
      `SELECT m.id, m.content, m.created_at, m.dm_id,
              p.username AS peer_username,
              COALESCE(
                NULLIF(d.name, ''),
                CASE WHEN d.is_group THEN (
                  SELECT string_agg(u2.display_name, ', ' ORDER BY m2.joined_at)
                    FROM dm_members m2 JOIN users u2 ON u2.id = m2.user_id
                   WHERE m2.dm_id = d.id
                ) ELSE p.display_name END,
                'Group'
              ) AS peer_name,
              u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_media_id
         FROM dm_messages m
         JOIN dms d ON d.id = m.dm_id
         LEFT JOIN users p ON NOT d.is_group
           AND p.id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END
         JOIN users u ON u.id = m.author_id
        WHERE (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $1)
               OR d.user_a = $1 OR d.user_b = $1)
          AND m.content ILIKE $2 ESCAPE '\\'
          AND m.created_at > $3
        ORDER BY m.created_at DESC
        LIMIT 30`,
      [req.user.id, pattern, since],
    );

    const results = [
      ...guildRows.map((row) => ({
        id: row.id,
        channelId: row.channel_id,
        channelName: row.channel_name,
        guildId: row.guild_id,
        guildName: row.guild_name,
        dmId: null,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
      ...dmRows.map((row) => ({
        id: row.id,
        channelId: null,
        channelName: row.peer_name,
        guildId: null,
        guildName: null,
        dmId: row.dm_id,
        content: row.content,
        createdAt: row.created_at,
        author: {
          id: row.author_id,
          username: row.username,
          displayName: row.display_name,
          avatarColor: row.avatar_color,
          avatarUrl: mediaUrl(row.avatar_media_id),
        },
      })),
    ]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30);

    res.json({ results });
  });
}
