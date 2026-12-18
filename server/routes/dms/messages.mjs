import crypto from 'node:crypto';
import { saveGif } from '../../gifMedia.mjs';
import { messageText } from '../../text.mjs';
import { one, run } from '../../db.mjs';
import { sendToUser } from '../../hub.mjs';
import { bumpOnce } from '../../metrics.mjs';
import { deliverDmMessage } from '../../dmDelivery.mjs';
import { isBlockedEither } from '../../friends.mjs';
import {
  dmForUser,
  dmMemberIds,
  dmOtherMemberIds,
  dmPayload,
  otherMember,
  mediaItemsFor,
  recentDmMessages,
  shapeDmMessage,
} from '../../dm.mjs';
import { publicUserFromSession } from '../../public.mjs';

/** Direct message list, sending, editing, deleting, reads and typing. */
export function registerMessages(router, ctx) {
  const { requireAuth, fail, rateLimit, now, ownsMedia, UUID, MAX_MESSAGE } = ctx;

  router.get('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    // Check membership before reading the page. A conversation this person
    // cannot see answers as missing and costs no message read.
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const messages = await recentDmMessages(dm.id, before, limit);
    res.json({ messages, hasMore: messages.length === limit });
  });

  router.post('/dms/:dmId/messages', requireAuth, async (req, res) => {
    let dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group && (await isBlockedEither(req.user.id, otherMember(dm, req.user.id))))
      return fail(res, 403, 'You cannot message this person.');
    const pendingRequest = !dm.is_group && dm.request_state === 'pending';
    const recipientReplying = pendingRequest && dm.requested_by !== req.user.id;
    if (pendingRequest && !recipientReplying) {
      const first = await one(
        'SELECT 1 AS ok FROM dm_messages WHERE dm_id = $1 AND author_id = $2 LIMIT 1',
        [dm.id, req.user.id],
      );
      if (first) return fail(res, 403, 'Wait for them to accept your message request.');
    }
    if (!rateLimit(`dm:${req.user.id}`, 12, 10_000)) return fail(res, 429, 'Slow down a moment.');

    const content = messageText(req.body?.content);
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
    const gifIn = String(req.body?.gif ?? '').trim();
    if (!content && !mediaId && !gifIn) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    // A GIF from the picker is stored as a picture, so no link is shown.
    if (gifIn && !mediaId) {
      if (!rateLimit(`gifmsg:${req.user.id}`, 8, 60_000)) {
        return fail(res, 429, 'Too many GIFs. Wait a moment.');
      }
      const saved = await saveGif(gifIn, req.user.id);
      if (!saved.ok) return fail(res, saved.status, saved.error);
      mediaIds.push(saved.id);
      mediaId = mediaIds[0] ?? saved.id;
    }
    // The insert names the picture column, so the column must exist even for a
    // message with no picture.

    // The browser makes the id up before it sends, so an optimistic bubble and
    // the pushed copy are the same message.
    const requested = String(req.body?.id ?? '');
    const id = /^[a-zA-Z0-9-]{8,64}$/.test(requested) ? requested : crypto.randomUUID();
    if (await one('SELECT 1 AS sent FROM dm_messages WHERE id = $1', [id])) {
      return fail(res, 409, 'Message already sent.');
    }

    // Replying to a request accepts it before the message is delivered, so
    // both people see a normal conversation with no request banner.
    let autoAccepted = false;
    if (recipientReplying) {
      const accepted = await one(
        `UPDATE dms SET request_state = 'accepted', requested_by = NULL, requested_at = NULL
          WHERE id = $1 AND request_state = 'pending' RETURNING *`,
        [dm.id],
      );
      if (!accepted) return fail(res, 404, 'Conversation not found.');
      dm = accepted;
      autoAccepted = true;
    }

    const row = {
      id,
      dm_id: dm.id,
      author_id: req.user.id,
      content,
      created_at: now(),
      edited_at: null,
      media_id: mediaId,
      media_ids: mediaIds,
    };
    await run(
      'INSERT INTO dm_messages (id, dm_id, author_id, content, created_at, media_id, media_ids) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [row.id, dm.id, req.user.id, content, row.created_at, mediaId, mediaIds],
    );
    if (autoAccepted) {
      for (const memberId of await dmMemberIds(dm.id)) {
        const view = await dmPayload(dm, memberId);
        sendToUser(memberId, {
          type: 'dm:change',
          dmId: dm.id,
          dm: view.dm,
          unread: view.unread,
        });
      }
    }
    void bumpOnce('first_message', req.user.id, { lifetime: true });

    // A sent message ends the typing label at once, before the message arrives.
    const typingStop = {
      type: 'dm:typing',
      dmId: dm.id,
      userId: req.user.id,
      displayName: req.user.displayName,
      stop: true,
    };
    if (dm.is_group) {
      for (const memberId of await dmOtherMemberIds(dm.id, req.user.id)) {
        sendToUser(memberId, typingStop);
      }
    } else {
      const peerId = otherMember(dm, req.user.id);
      if (peerId) sendToUser(peerId, typingStop);
    }

    const author = publicUserFromSession(req.user);
    const message = shapeDmMessage(row, await mediaItemsFor(mediaIds), author);
    const pushBody = content
      ? content.slice(0, 80)
      : message.mediaType === 'file'
        ? 'Sent a file.'
        : 'Sent a picture.';
    await deliverDmMessage({ dm, sender: req.user, author, message, pushBody });
    res.status(201).json({ message });
  });

  router.patch('/dms/:dmId/messages/:messageId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const existing = await one('SELECT * FROM dm_messages WHERE id = $1 AND dm_id = $2', [
      req.params.messageId,
      dm.id,
    ]);
    if (!existing) return fail(res, 404, 'Message not found.');
    if (existing.author_id !== req.user.id)
      return fail(res, 403, 'You can only edit your own messages.');

    const content = messageText(req.body?.content);
    if (!content) return fail(res, 400, 'Message is empty.');
    if (content.length > MAX_MESSAGE) return fail(res, 400, 'Message is too long.');

    const edited = now();
    await run('UPDATE dm_messages SET content = $1, edited_at = $2 WHERE id = $3', [
      content,
      edited,
      existing.id,
    ]);
    const ids =
      Array.isArray(existing.media_ids) && existing.media_ids.length
        ? existing.media_ids
        : existing.media_id
          ? [existing.media_id]
          : [];
    const message = shapeDmMessage(
      { ...existing, content, edited_at: edited },
      await mediaItemsFor(ids),
      publicUserFromSession(req.user),
    );
    const payload = { type: 'dm:update', dmId: dm.id, message };
    sendToUser(req.user.id, payload);
    if (dm.is_group) {
      for (const memberId of await dmOtherMemberIds(dm.id, req.user.id)) {
        sendToUser(memberId, payload);
      }
    } else {
      const peerId = otherMember(dm, req.user.id);
      if (!(await isBlockedEither(req.user.id, peerId))) sendToUser(peerId, payload);
    }
    res.json({ message });
  });

  router.delete('/dms/:dmId/messages/:messageId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const existing = await one('SELECT * FROM dm_messages WHERE id = $1 AND dm_id = $2', [
      req.params.messageId,
      dm.id,
    ]);
    if (!existing) return fail(res, 404, 'Message not found.');
    if (existing.author_id !== req.user.id)
      return fail(res, 403, 'You can only delete your own messages.');
    if (!dm.is_group && dm.request_state === 'pending') {
      return fail(res, 403, 'Wait for them to accept your message request.');
    }

    await run('DELETE FROM dm_messages WHERE id = $1', [existing.id]);
    // Other members may have that message counted as unread. Send each their
    // new count so their tab title and badge both drop by one.
    if (dm.is_group) {
      for (const memberId of await dmMemberIds(dm.id)) {
        const view = await dmPayload(dm, memberId);
        sendToUser(memberId, {
          type: 'dm:delete',
          dmId: dm.id,
          messageId: existing.id,
          authorId: existing.author_id,
          unread: view.unread,
        });
      }
    } else {
      const peerId = otherMember(dm, req.user.id);
      const blocked = await isBlockedEither(req.user.id, peerId);
      const peerView = await dmPayload(dm, peerId);
      const payload = {
        type: 'dm:delete',
        dmId: dm.id,
        messageId: existing.id,
        authorId: existing.author_id,
        unread: peerView.unread,
      };
      sendToUser(req.user.id, payload);
      if (!blocked) sendToUser(peerId, payload);
    }
    res.json({ ok: true });
  });

  router.post('/dms/:dmId/read', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const at = Math.min(Number(req.body?.at) || now(), now());
    await run(
      `INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (dm_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
      [dm.id, req.user.id, at],
    );
    if (!dm.is_group) {
      const peerId = otherMember(dm, req.user.id);
      if (!(await isBlockedEither(req.user.id, peerId))) {
        sendToUser(peerId, {
          type: 'dm:read',
          dmId: dm.id,
          userId: req.user.id,
          at,
        });
      }
    }
    res.json({ ok: true });
  });

  router.post('/dms/:dmId/typing', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-typing:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group && (await isBlockedEither(req.user.id, otherMember(dm, req.user.id))))
      return fail(res, 403, 'You cannot message this person.');
    if (!dm.is_group && dm.request_state === 'pending') {
      return fail(res, 403, 'Wait for them to accept your message request.');
    }
    const recipients = dm.is_group
      ? await dmOtherMemberIds(dm.id, req.user.id)
      : [otherMember(dm, req.user.id)];
    for (const memberId of recipients) {
      sendToUser(memberId, {
        type: 'dm:typing',
        dmId: dm.id,
        userId: req.user.id,
        displayName: req.user.displayName,
      });
    }
    res.json({ ok: true });
  });
}
