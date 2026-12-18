import crypto from 'node:crypto';
import { take, waitSeconds } from '../../rate.mjs';
import { messageText } from '../../text.mjs';
import { one, run, tx } from '../../db.mjs';
import { broadcastChannel, sendToUser } from '../../hub.mjs';
import { channelAccess, BITS } from '../../perms.mjs';
import { bumpOnce } from '../../metrics.mjs';
import { pollsFor } from '../../messagePage.mjs';
import { publicUserFromSession } from '../../public.mjs';
import { needsScreening } from '../../screening.mjs';

/** Poll creation and voting. */
export function registerPolls(router, ctx) {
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
  } = ctx;

  // A poll is one message with a question and 2 to 10 answers. The message
  // text is the question, so search, replies and the inbox can show it.
  router.post('/channels/:channelId/polls', requireAuth, async (req, res) => {
    const channel = await channelVisible(req.params.channelId, req.user.id);
    if (!channel) return fail(res, 404, 'Channel not found.');
    if (channel.type !== 'text') return fail(res, 400, 'Polls only work in text channels.');
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    if (await needsScreening(channel.guild_id, req.user.id)) {
      return fail(res, 403, 'Accept the server rules before posting.');
    }
    const access = await channelAccess(channel.id, channel.guild_id, req.user.id, 'sendMessages');
    if (!access.ok) return fail(res, access.status, access.error);
    if ((access.bits & BITS.createPolls) === 0) {
      return fail(res, 403, 'You cannot create polls here.');
    }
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
    // Discord lets anyone who can see the channel vote, even in a read-only
    // channel. A timeout still stops voting, and so does unaccepted screening.
    if (await memberIsTimedOut(channel, req.user.id)) {
      return fail(res, 403, 'You are timed out in this server.');
    }
    if (await needsScreening(channel.guild_id, req.user.id)) {
      return fail(res, 403, 'Accept the server rules before voting.');
    }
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
    if (!fullRow) return fail(res, 404, 'Poll not found.');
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
}
