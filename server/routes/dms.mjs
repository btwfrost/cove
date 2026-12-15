import crypto from 'node:crypto';
import { saveGif } from '../gifMedia.mjs';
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
import { broadcastGuild, hasSockets, sendToPeers, sendToUser } from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { bumpOnce } from '../metrics.mjs';
import { invalidateGuildCache } from '../rooms.mjs';
import { cachedIceServers } from '../rtc.mjs';
import { turnstileEnabled, turnstileSiteKey, verifyTurnstile } from '../turnstile.mjs';
import {
  areFriends,
  blockedList,
  friendList,
  friendshipBetween,
  isBlockedEither,
  relationFor,
  requestsFor,
} from '../friends.mjs';
import {
  dmForUser,
  dmList,
  dmPayload,
  openDm,
  otherMember,
  mediaItemsFor,
  recentDmMessages,
  shapeDmMessage,
} from '../dm.mjs';
import { mediaUrl, publicUser, publicUserFromSession } from '../public.mjs';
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
  namesFromBits,
  permissionsFor,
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
export function addDmRoutes(router, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    contactText,
    ownsMedia,
    roleColor,
    parsePermissions,
    shapeRole,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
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

  /* ----------------------------------------------------------------- friends */

  router.get('/friends', requireAuth, async (req, res) => {
    const { incoming, outgoing } = await requestsFor(req.user.id);
    res.json({ friends: await friendList(req.user.id), incoming, outgoing });
  });

  /* ------------------------------------------------------------------ blocks */

  router.get('/blocks', requireAuth, async (req, res) => {
    res.json({ blocked: await blockedList(req.user.id) });
  });

  router.post('/blocks/:userId', requireAuth, async (req, res) => {
    const targetId = String(req.params.userId ?? '');
    if (!targetId) return fail(res, 400, 'Pick someone.');
    if (targetId === req.user.id) return fail(res, 400, 'You cannot block yourself.');
    const target = await one('SELECT id FROM users WHERE id = $1', [targetId]);
    if (!target) return fail(res, 404, 'No such person.');

    await run(
      'INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [req.user.id, targetId, now()],
    );
    // A block ends the friendship and any pending request between the two.
    await run(
      'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
      [req.user.id, targetId],
    );
    // A block must stop a call that is already ringing or open, not only
    // future messages.
    const call = await one(
      'SELECT id FROM dms WHERE (user_a = $1 AND user_b = $2) OR (user_a = $2 AND user_b = $1)',
      [req.user.id, targetId],
    );
    if (call) {
      for (const id of [req.user.id, targetId])
        sendToUser(id, { type: 'dm:call-end', dmId: call.id });
    }
    const me = publicUserFromSession(req.user);
    sendToUser(req.user.id, { type: 'friend:remove', user: me, peer: me });
    res.json({ ok: true });
  });

  router.delete('/blocks/:userId', requireAuth, async (req, res) => {
    const targetId = String(req.params.userId ?? '');
    await run('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [
      req.user.id,
      targetId,
    ]);
    res.json({ ok: true });
  });

  router.post('/friends/request', requireAuth, async (req, res) => {
    if (!rateLimit(`friend:${req.user.id}`, 30, 60 * 60_000))
      return fail(res, 429, 'Too many requests. Try again later.');
    const username = String(req.body?.username ?? '').trim().toLowerCase();
    if (!username) return fail(res, 400, 'Type a username.');
    const target = await one('SELECT * FROM users WHERE username = $1', [username]);
    if (!target) return fail(res, 404, 'No one has that username.');
    if (target.id === req.user.id) return fail(res, 400, 'That is you.');

    if (await isBlockedEither(req.user.id, target.id))
      return fail(res, 403, 'You cannot send a request to this person.');
    const existing = await friendshipBetween(req.user.id, target.id);
    if (existing) {
      if (existing.status === 'accepted') return fail(res, 409, 'You are already friends.');
      if (existing.requester_id === req.user.id) return fail(res, 409, 'You already asked.');
      return fail(res, 409, 'They asked you first. Accept it in your friend list.');
    }

    await run(
      "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, 'pending', $4)",
      [crypto.randomUUID(), req.user.id, target.id, now()],
    );
    const me = publicUserFromSession(req.user);
    sendToUser(target.id, { type: 'friend:request', user: me, peer: me });
    res.status(201).json({ user: publicUser(target), request: { user: publicUser(target) } });
  });

  router.post('/friends/accept', requireAuth, async (req, res) => {
    const userId = String(req.body?.userId ?? '');
    const row = await one(
      "SELECT * FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
      [userId, req.user.id],
    );
    if (!row) return fail(res, 404, 'That request is gone.');
    await run("UPDATE friendships SET status = 'accepted' WHERE id = $1", [row.id]);
    const other = await one('SELECT * FROM users WHERE id = $1', [userId]);
    const friend = other ? publicUser(other) : null;
    if (friend) {
      sendToUser(userId, { type: 'friend:accept', user: friend, peer: publicUserFromSession(req.user) });
    }
    res.json({ ok: true, friend });
  });

  router.post('/friends/decline', requireAuth, async (req, res) => {
    const userId = String(req.body?.userId ?? '');
    const removed = await run(
      "DELETE FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
      [userId, req.user.id],
    );
    if (!removed) return fail(res, 404, 'That request is gone.');
    res.json({ ok: true });
  });

  router.delete('/friends/:userId', requireAuth, async (req, res) => {
    const userId = String(req.params.userId ?? '');
    const removed = await run(
      'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
      [req.user.id, userId],
    );
    if (!removed) return fail(res, 404, 'You are not friends.');
    const me = publicUserFromSession(req.user);
    sendToUser(userId, { type: 'friend:remove', user: me, peer: me });
    res.json({ ok: true });
  });

  router.get('/users/search', requireAuth, async (req, res) => {
    if (!rateLimit(`search:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const q = plainText(req.query.q, 40);
    if (q.length < 2) return res.json({ users: [] });
    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const rows = await all(
      `SELECT * FROM users
        WHERE username ILIKE $1 ESCAPE '\\' OR display_name ILIKE $1 ESCAPE '\\'
        ORDER BY username
        LIMIT 10`,
      [pattern],
    );
    const users = [];
    for (const row of rows) {
      users.push({ ...publicUser(row), relation: await relationFor(req.user.id, row.id) });
    }
    res.json({ users });
  });



  /* ------------------------------------------------------------- direct messages */

  router.post('/dms', requireAuth, async (req, res) => {
    const peerId = String(req.body?.userId ?? '');
    if (!peerId) return fail(res, 400, 'Pick someone.');
    if (peerId === req.user.id) return fail(res, 400, 'You cannot message yourself.');
    const peer = await one('SELECT * FROM users WHERE id = $1', [peerId]);
    if (!peer) return fail(res, 404, 'No such person.');
    if (await isBlockedEither(req.user.id, peerId))
      return fail(res, 403, 'You cannot message this person.');
    if (!(await areFriends(req.user.id, peerId)))
      return fail(res, 403, 'You can only message friends.');

    const dm = await openDm(req.user.id, peerId);
    const mine = await dmPayload(dm, req.user.id);
    const theirs = await dmPayload(dm, peerId);
    sendToUser(peerId, {
      type: 'dm:create',
      dmId: dm.id,
      dm: theirs.dm,
      unread: theirs.unread,
      peer: publicUserFromSession(req.user),
    });
    res.status(201).json(mine);
  });

  router.get('/dms', requireAuth, async (req, res) => {
    res.json({ dms: await dmList(req.user.id) });
  });

  // Ignore, or a ring that timed out, ends the call for both people. Without
  // this the caller sits alone in an empty room until they leave by hand.
  router.post('/dms/:dmId/decline-call', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    for (const id of [dm.user_a, dm.user_b]) sendToUser(id, { type: 'dm:call-end', dmId: dm.id });
    res.json({ ok: true });
  });

  router.get('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const messages = await recentDmMessages(dm.id, before, limit);
    res.json({ messages, hasMore: messages.length === limit });
  });

  router.post('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (await isBlockedEither(req.user.id, otherMember(dm, req.user.id)))
      return fail(res, 403, 'You cannot message this person.');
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
    void bumpOnce('first_message', req.user.id, { lifetime: true });

    const message = shapeDmMessage(row, await mediaItemsFor(mediaIds));
    const payload = {
      type: 'dm:create',
      dmId: dm.id,
      message,
      author: publicUserFromSession(req.user),
    };
    sendToUser(req.user.id, payload);
    const peerId = otherMember(dm, req.user.id);
    sendToUser(peerId, payload);
    // A closed tab or a sleeping phone still hears about a new message.
    if (!hasSockets(peerId)) {
      void notifyUser(peerId, {
        title: req.user.displayName || req.user.username,
        body: content
          ? content.slice(0, 80)
          : message.mediaType === 'file'
            ? 'Sent a file.'
            : 'Sent a picture.',
        url: `/dm/${dm.id}`,
        tag: `dm-${dm.id}`,
      });
    }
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
    );
    const peerId = otherMember(dm, req.user.id);
    const blocked = await isBlockedEither(req.user.id, peerId);
    const payload = { type: 'dm:update', dmId: dm.id, message };
    sendToUser(req.user.id, payload);
    if (!blocked) sendToUser(peerId, payload);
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

    await run('DELETE FROM dm_messages WHERE id = $1', [existing.id]);
    // The other person may have that message counted as unread. Send the new
    // count so their tab title and badge both drop by one.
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
    const peerId = otherMember(dm, req.user.id);
    if (!(await isBlockedEither(req.user.id, peerId))) {
      sendToUser(peerId, {
        type: 'dm:read',
        dmId: dm.id,
        userId: req.user.id,
        at,
      });
    }
    res.json({ ok: true });
  });

  router.post('/dms/:dmId/typing', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-typing:${req.user.id}`, 90, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (await isBlockedEither(req.user.id, otherMember(dm, req.user.id)))
      return fail(res, 403, 'You cannot message this person.');
    sendToUser(otherMember(dm, req.user.id), {
      type: 'dm:typing',
      dmId: dm.id,
      userId: req.user.id,
      displayName: req.user.displayName,
    });
    res.json({ ok: true });
  });
}
