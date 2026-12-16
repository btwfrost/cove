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
import {
  invalidateGuildCache,
  leaveRoom,
  roomMembers,
  roomMembersAll,
  roomSnapshotAll,
} from '../rooms.mjs';
import { deliverDmMessage } from '../dmDelivery.mjs';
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
  dmById,
  dmForUser,
  dmList,
  dmMemberIds,
  dmOtherMemberIds,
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

  const GROUP_MAX = 10;
  const groupName = (value) => plainText(value, 100) || null;

  /** Sends each member their own view of a renamed or reshaped group. */
  async function broadcastDmChange(dm) {
    for (const memberId of await dmMemberIds(dm.id)) {
      const view = await dmPayload(dm, memberId);
      sendToUser(memberId, { type: 'dm:change', dmId: dm.id, dm: view.dm, unread: view.unread });
    }
  }

  /** Takes a removed person out of any call the conversation still holds. */
  async function removeFromDmCall(dmId, targetId, remainingIds) {
    const roomId = `dm:${dmId}`;
    if (!roomMembers(roomId).includes(targetId)) return;
    leaveRoom(roomId, targetId);
    // The removed person already gets dm:removed, which leaves the call on
    // their own devices. Everyone left in the room hears the seat open.
    for (const id of remainingIds) {
      sendToUser(id, { type: 'voice:leave', channelId: roomId, userId: targetId });
    }
    const count = (await roomMembersAll(roomId)).length;
    if (count === 0) {
      for (const id of [targetId, ...remainingIds]) {
        sendToUser(id, { type: 'dm:call-end', dmId });
      }
    } else {
      for (const id of remainingIds) {
        sendToUser(id, { type: 'dm:call-active', dmId, channelId: roomId, active: true, count });
      }
    }
  }

  /** Locks people in a fixed order, so a block and a group change cannot pass each other. */
  async function lockUsers(client, ids) {
    const unique = [...new Set(ids.filter(Boolean))].sort();
    if (!unique.length) return;
    await client.query(
      'SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE',
      [unique],
    );
  }

  /**
   * Takes one person out of a group inside a caller-owned transaction. The
   * group closes when fewer than two people would remain. Leaving, removing
   * and blocking share this so access, calls and events stay the same.
   */
  async function removeGroupMemberInTx(
    client,
    dmId,
    targetId,
    requireUserId = null,
    ignoreMissing = false,
  ) {
    const locked = await client.query('SELECT * FROM dms WHERE id = $1 FOR UPDATE', [dmId]);
    const row = locked.rows[0];
    if (!row || !row.is_group) {
      if (ignoreMissing) return null;
      throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    }
    const rows = await client.query(
      'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id',
      [dmId],
    );
    const ids = rows.rows.map((item) => item.user_id);
    if (requireUserId && !ids.includes(requireUserId)) {
      throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    }
    if (!ids.includes(targetId)) {
      if (ignoreMissing) return null;
      throw Object.assign(new Error('They are not in this group.'), { status: 404 });
    }
    const remaining = ids.filter((id) => id !== targetId);
    await client.query('DELETE FROM dm_members WHERE dm_id = $1 AND user_id = $2', [
      dmId,
      targetId,
    ]);
    await client.query('DELETE FROM dm_reads WHERE dm_id = $1 AND user_id = $2', [
      dmId,
      targetId,
    ]);
    const gone = remaining.length < 2;
    if (gone) await client.query('DELETE FROM dms WHERE id = $1', [dmId]);
    return { remaining, gone };
  }

  /** Sends the socket events for a membership change after it is committed. */
  async function publishGroupRemoval(dmId, targetId, outcome) {
    sendToUser(targetId, { type: 'dm:removed', dmId });
    await removeFromDmCall(dmId, targetId, outcome.remaining);
    if (outcome.gone) {
      for (const id of outcome.remaining) sendToUser(id, { type: 'dm:removed', dmId });
      return { ...outcome, updated: null };
    }
    const updated = await dmById(dmId);
    if (updated) await broadcastDmChange(updated);
    return { ...outcome, updated };
  }

  async function removeGroupMember(dmId, targetId, requireUserId = null) {
    const outcome = await tx((client) =>
      removeGroupMemberInTx(client, dmId, targetId, requireUserId),
    );
    return publishGroupRemoval(dmId, targetId, outcome);
  }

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

    const outcomes = [];
    await tx(async (client) => {
      await lockUsers(client, [req.user.id, targetId]);
      // The block is stored in the same transaction that removes the person
      // from your groups, so a group add or join cannot slip past it.
      await client.query(
        'INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [req.user.id, targetId, now()],
      );
      // A block ends the friendship and any pending request between the two.
      await client.query(
        'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
        [req.user.id, targetId],
      );
      // Lock every group the blocker is in, even if the blocked person has
      // not joined it yet. The membership check runs under that lock.
      const groups = await client.query(
        `SELECT d.id FROM dms d
          WHERE d.is_group = TRUE
            AND EXISTS (SELECT 1 FROM dm_members m WHERE m.dm_id = d.id AND m.user_id = $1)
          ORDER BY d.id`,
        [req.user.id],
      );
      for (const group of groups.rows) {
        const outcome = await removeGroupMemberInTx(client, group.id, targetId, null, true);
        if (outcome) outcomes.push({ dmId: group.id, outcome });
      }
    });
    for (const item of outcomes) {
      await publishGroupRemoval(item.dmId, targetId, item.outcome);
    }
    // A block must stop a call that is already ringing or open, not only
    // future messages.
    const call = await one(
      'SELECT id FROM dms WHERE is_group = FALSE AND ((user_a = $1 AND user_b = $2) OR (user_a = $2 AND user_b = $1))',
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
    const list = await dmList(req.user.id);
    // Active group calls live in the voice rooms. Send a snapshot with the DM
    // list so a reload, reconnect, or late open still shows the Join card and
    // the open-call state even when the tab missed socket events.
    const counts = new Map();
    for (const entry of await roomSnapshotAll()) {
      if (!String(entry.channelId).startsWith('dm:')) continue;
      counts.set(entry.channelId, (counts.get(entry.channelId) ?? 0) + 1);
    }
    res.json({
      dms: list.map((entry) =>
        entry.dm.isGroup
          ? {
              ...entry,
              activeCall: { count: counts.get(`dm:${entry.dm.id}`) ?? 0 },
            }
          : entry,
      ),
    });
  });

  /* ------------------------------------------------- group safety extras */

  /** Notice choice for one person in one conversation. Missing rows mean all. */
  async function dmNotifyFor(dmId, userId) {
    const row = await one(
      'SELECT level, sound FROM dm_notify_prefs WHERE dm_id = $1 AND user_id = $2',
      [dmId, userId],
    );
    return {
      level: row?.level ?? 'all',
      sound: row ? Boolean(row.sound) : true,
    };
  }

  router.get('/dms/:dmId/notify', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    res.json(await dmNotifyFor(dm.id, req.user.id));
  });

  router.put('/dms/:dmId/notify', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-notify:${req.user.id}`, 60, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    const level = String(req.body?.level ?? '');
    if (!['all', 'mentions', 'none'].includes(level))
      return fail(res, 400, 'Pick all notices, mentions only, or muted.');
    const sound = req.body?.sound !== false;
    await run(
      `INSERT INTO dm_notify_prefs (dm_id, user_id, level, sound)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (dm_id, user_id) DO UPDATE SET level = EXCLUDED.level, sound = EXCLUDED.sound`,
      [dm.id, req.user.id, level, sound],
    );
    res.json({ ok: true, level, sound });
  });

  async function inviteView(row) {
    return {
      id: row.id,
      dmId: row.dm_id,
      groupName: row.group_name ?? null,
      createdAt: row.created_at,
      inviter: row.inviter_id
        ? {
            id: row.inviter_id,
            username: row.inviter_username,
            displayName: row.inviter_name,
            avatarColor: row.inviter_color,
            avatarUrl: mediaUrl(row.inviter_avatar),
          }
        : null,
    };
  }

  /** Pending group invitations for the signed-in person. */
  router.get('/dm-invites', requireAuth, async (req, res) => {
    const rows = await all(
      `SELECT i.*, d.name AS group_name,
              u.id AS inviter_id, u.username AS inviter_username, u.display_name AS inviter_name,
              u.avatar_color AS inviter_color, u.avatar_media_id AS inviter_avatar
         FROM dm_group_invites i
         JOIN dms d ON d.id = i.dm_id AND d.is_group = TRUE
         JOIN users u ON u.id = i.inviter_id
        WHERE i.invitee_id = $1
        ORDER BY i.created_at DESC LIMIT 30`,
      [req.user.id],
    );
    res.json({ invites: await Promise.all(rows.map(inviteView)) });
  });

  /** A member invites a friend. The friend accepts or declines before joining. */
  router.post('/dms/:dmId/invites', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-invite:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group) return fail(res, 400, 'Only groups take invitations.');
    const userId = String(req.body?.userId ?? req.body?.userIds?.[0] ?? '').trim();
    if (!UUID.test(userId)) return fail(res, 400, 'Pick someone from your friend list.');
    if (userId === req.user.id) return fail(res, 400, 'You are already in the group.');
    const target = await one('SELECT id FROM users WHERE id = $1', [userId]);
    if (!target) return fail(res, 404, 'No such person.');
    const current = await dmMemberIds(dm.id);
    if (current.includes(userId)) return fail(res, 409, 'They are already in this group.');
    if (current.length >= GROUP_MAX)
      return fail(res, 400, `Group messages hold up to ${GROUP_MAX} people.`);
    if (await isBlockedEither(req.user.id, userId))
      return fail(res, 403, 'You cannot invite someone you blocked.');
    if (!(await areFriends(req.user.id, userId)))
      return fail(res, 403, 'You can only invite friends to a group.');
    for (const memberId of current) {
      if (await isBlockedEither(userId, memberId))
        return fail(res, 403, 'Someone in this group has blocked that person.');
    }
    const id = crypto.randomUUID();
    const at = now();
    await run(
      `INSERT INTO dm_group_invites (id, dm_id, inviter_id, invitee_id, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (dm_id, invitee_id) DO UPDATE
         SET id = EXCLUDED.id, inviter_id = EXCLUDED.inviter_id, created_at = EXCLUDED.created_at`,
      [id, dm.id, req.user.id, userId, at],
    );
    const inviter = publicUserFromSession(req.user);
    sendToUser(userId, {
      type: 'dm:invite',
      invite: {
        id,
        dmId: dm.id,
        groupName: dm.name ?? null,
        createdAt: at,
        inviter,
      },
    });
    if (!hasSockets(userId)) {
      void notifyUser(userId, {
        title: inviter.displayName || inviter.username,
        body: dm.name ? `Invited you to ${dm.name}.` : 'Invited you to a group.',
        url: '/dm',
        tag: `dm-invite-${id}`,
      });
    }
    res.status(201).json({
      ok: true,
      inviteId: id,
      invite: { id, dmId: dm.id, groupName: dm.name ?? null, createdAt: at, inviter },
    });
  });

  /** Adds the invitee under the same locks and limits as any other join. */
  async function acceptGroupJoin(dmId, userId, client) {
    const locked = await client.query('SELECT * FROM dms WHERE id = $1 FOR UPDATE', [dmId]);
    const row = locked.rows[0];
    if (!row || !row.is_group)
      throw Object.assign(new Error('That group is gone.'), { status: 404 });
    const memberRows = await client.query(
      'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id',
      [dmId],
    );
    const ids = memberRows.rows.map((item) => item.user_id);
    // Joining by an invite link (or accepting an invite after already joining)
    // clears any pending invitation rows for this person.
    await client.query('DELETE FROM dm_group_invites WHERE dm_id = $1 AND invitee_id = $2', [
      dmId,
      userId,
    ]);
    if (ids.includes(userId)) return { added: false };
    if (ids.length >= GROUP_MAX)
      throw Object.assign(new Error('That group is full.'), { status: 409 });
    if (ids.length) {
      const blocked = await client.query(
        `SELECT 1 AS ok FROM blocks
          WHERE (blocker_id = $1 AND blocked_id = ANY($2::text[]))
             OR (blocked_id = $1 AND blocker_id = ANY($2::text[]))
          LIMIT 1`,
        [userId, ids],
      );
      if (blocked.rows.length)
        throw Object.assign(new Error('You cannot join this group.'), { status: 403 });
    }
    const at = now();
    await client.query(
      'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [dmId, userId, at],
    );
    await client.query(
      `INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
       ON CONFLICT (dm_id, user_id) DO NOTHING`,
      [dmId, userId, at],
    );
    return { added: true };
  }

  router.post('/dm-invites/:id/accept', requireAuth, async (req, res) => {
    const invite = await one(
      'SELECT * FROM dm_group_invites WHERE id = $1 AND invitee_id = $2',
      [req.params.id, req.user.id],
    );
    if (!invite) return fail(res, 404, 'That invitation is gone.');
    try {
      await tx(async (client) => {
        await lockUsers(client, [req.user.id, invite.inviter_id]);
        const lockedInvite = await client.query(
          'SELECT * FROM dm_group_invites WHERE id = $1 AND invitee_id = $2 FOR UPDATE',
          [req.params.id, req.user.id],
        );
        if (!lockedInvite.rows[0])
          throw Object.assign(new Error('That invitation is gone.'), { status: 404 });
        await acceptGroupJoin(invite.dm_id, req.user.id, client);
        await client.query(
          'DELETE FROM dm_group_invites WHERE dm_id = $1 AND invitee_id = $2',
          [invite.dm_id, req.user.id],
        );
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const updated = await dmById(invite.dm_id);
    if (!updated) return fail(res, 404, 'That group is gone.');
    await broadcastDmChange(updated);
    res.json(await dmPayload(updated, req.user.id));
  });

  router.post('/dm-invites/:id/decline', requireAuth, async (req, res) => {
    const removed = await one(
      'DELETE FROM dm_group_invites WHERE id = $1 AND invitee_id = $2 RETURNING dm_id',
      [req.params.id, req.user.id],
    );
    if (!removed) return fail(res, 404, 'That invitation is gone.');
    res.json({ ok: true });
  });

  router.get('/dms/:dmId/invite-link', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    const row = await one(
      'SELECT code FROM dm_invite_links WHERE dm_id = $1 AND revoked_at IS NULL',
      [dm.id],
    );
    res.json({ link: row ? { code: row.code, path: `/dm-invite/${row.code}` } : null });
  });

  router.post('/dms/:dmId/invite-link', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-link:${req.user.id}`, 20, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    const code = crypto.randomBytes(9).toString('base64url');
    await run(
      `INSERT INTO dm_invite_links (dm_id, code, created_by, created_at, revoked_at)
       VALUES ($1, $2, $3, $4, NULL)
       ON CONFLICT (dm_id) DO UPDATE SET code = EXCLUDED.code, created_by = EXCLUDED.created_by,
         created_at = EXCLUDED.created_at, revoked_at = NULL`,
      [dm.id, code, req.user.id, now()],
    );
    res.status(201).json({ link: { code, path: `/dm-invite/${code}` } });
  });

  router.delete('/dms/:dmId/invite-link', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm || !dm.is_group) return fail(res, 404, 'Group not found.');
    await run('UPDATE dm_invite_links SET revoked_at = $1 WHERE dm_id = $2 AND revoked_at IS NULL', [
      now(),
      dm.id,
    ]);
    res.json({ ok: true });
  });

  router.post('/dm-invite-links/:code/join', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-link-join:${req.user.id}`, 20, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const code = String(req.params.code ?? '').trim();
    const row = await one(
      `SELECT l.dm_id, l.created_by FROM dm_invite_links l
         JOIN dms d ON d.id = l.dm_id AND d.is_group = TRUE
        WHERE l.code = $1 AND l.revoked_at IS NULL`,
      [code],
    );
    if (!row) return fail(res, 404, 'That invite link is not active.');
    try {
      await tx(async (client) => {
        await lockUsers(client, [req.user.id, row.created_by]);
        await acceptGroupJoin(row.dm_id, req.user.id, client);
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const updated = await dmById(row.dm_id);
    if (!updated) return fail(res, 404, 'That group is gone.');
    await broadcastDmChange(updated);
    res.json(await dmPayload(updated, req.user.id));
  });

  async function missedView(row) {
    return {
      id: row.id,
      dmId: row.dm_id,
      createdAt: row.created_at,
      caller: {
        id: row.caller_id,
        username: row.username,
        displayName: row.display_name ?? 'Someone',
        avatarColor: row.avatar_color ?? '#5865f2',
        avatarUrl: mediaUrl(row.avatar_media),
      },
    };
  }

  router.get('/dms/:dmId/missed', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const rows = await all(
      `SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_media_id AS avatar_media
         FROM dm_missed_calls m
         LEFT JOIN users u ON u.id = m.caller_id
        WHERE m.dm_id = $1 AND m.user_id = $2
        ORDER BY m.created_at DESC LIMIT 5`,
      [dm.id, req.user.id],
    );
    res.json({ missed: await Promise.all(rows.map(missedView)) });
  });

  router.post('/dms/:dmId/missed', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-missed:${req.user.id}`, 30, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const callerId = String(req.body?.callerId ?? '');
    const caller = await one('SELECT * FROM users WHERE id = $1', [callerId]);
    if (!caller) return fail(res, 404, 'No such person.');
    if (callerId === req.user.id) return fail(res, 400, 'You cannot miss your own call.');
    const callerMember = await one('SELECT 1 AS ok FROM dm_members WHERE dm_id = $1 AND user_id = $2', [
      dm.id,
      callerId,
    ]);
    if (!callerMember) return fail(res, 400, 'That person is not in this conversation.');
    const id = crypto.randomUUID();
    const at = now();
    await run(
      'INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, dm.id, req.user.id, callerId, at],
    );
    await run('DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2', [
      req.user.id,
      at - 7 * 24 * 60 * 60_000,
    ]);
    const row = await one(
      `SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_media_id AS avatar_media
         FROM dm_missed_calls m LEFT JOIN users u ON u.id = m.caller_id WHERE m.id = $1`,
      [id],
    );
    res.status(201).json({ missed: await missedView(row) });
  });

  router.delete('/dms/:dmId/missed/:missedId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    await run('DELETE FROM dm_missed_calls WHERE id = $1 AND dm_id = $2 AND user_id = $3', [
      req.params.missedId,
      dm.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  });

  // A named group message, with at least three people in total.
  router.post('/dms/group', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-group:${req.user.id}`, 20, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const raw = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
    const userIds = [...new Set(raw.map((value) => String(value ?? '')).filter(Boolean))];
    if (userIds.includes(req.user.id)) return fail(res, 400, 'You cannot add yourself.');
    if (userIds.length < 2) return fail(res, 400, 'Pick at least two friends.');
    if (userIds.length > GROUP_MAX - 1)
      return fail(res, 400, `Group messages hold up to ${GROUP_MAX} people.`);
    const rawName = String(req.body?.name ?? '').trim();
    if (rawName.length > 100) return fail(res, 400, 'Group names stay under 100 characters.');
    const name = groupName(rawName);
    for (const userId of userIds) {
      if (!UUID.test(userId)) return fail(res, 400, 'Pick people from your friend list.');
      const target = await one('SELECT * FROM users WHERE id = $1', [userId]);
      if (!target) return fail(res, 404, 'No such person.');
      if (await isBlockedEither(req.user.id, userId))
        return fail(res, 403, 'You cannot add someone you blocked.');
      if (!(await areFriends(req.user.id, userId)))
        return fail(res, 403, 'You can only add friends to a group.');
    }
    const id = crypto.randomUUID();
    const at = now();
    const members = [req.user.id, ...userIds];
    try {
      await tx(async (client) => {
        // Lock every member before checking blocks, so a block that lands at
        // the same time either stops the group or removes the person after.
        await lockUsers(client, members);
        const pairBlocked = await client.query(
          `SELECT 1 AS ok FROM blocks
            WHERE blocker_id = ANY($1::text[]) AND blocked_id = ANY($1::text[])
            LIMIT 1`,
          [members],
        );
        if (pairBlocked.rows.length) {
          throw Object.assign(new Error('You cannot add people who have blocked each other.'), {
            status: 403,
          });
        }
        await client.query(
          'INSERT INTO dms (id, user_a, user_b, is_group, name, created_at) VALUES ($1, NULL, NULL, TRUE, $2, $3)',
          [id, name, at],
        );
        for (let index = 0; index < members.length; index += 1) {
          await client.query(
            'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
            [id, members[index], at + index],
          );
        }
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const dm = await dmById(id);
    const mine = await dmPayload(dm, req.user.id);
    for (const userId of userIds) {
      const view = await dmPayload(dm, userId);
      sendToUser(userId, { type: 'dm:change', dmId: id, dm: view.dm, unread: view.unread });
      if (!hasSockets(userId)) {
        void notifyUser(userId, {
          title: req.user.displayName || req.user.username,
          body: name
            ? `Added you to ${name}.`
            : 'Started a group message with you.',
          url: `/dm/${id}`,
          tag: `dm-${id}`,
        });
      }
    }
    res.status(201).json(mine);
  });

  // Rename a group message. An empty name goes back to the member list.
  router.patch('/dms/:dmId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group) return fail(res, 400, 'Only group messages can be named.');
    const rawName = String(req.body?.name ?? '').trim();
    if (rawName.length > 100) return fail(res, 400, 'Group names stay under 100 characters.');
    await run('UPDATE dms SET name = $1 WHERE id = $2', [groupName(rawName), dm.id]);
    const updated = await dmById(dm.id);
    await broadcastDmChange(updated);
    res.json(await dmPayload(updated, req.user.id));
  });

  // Add friends to a group. Adding someone to a one to one thread turns that
  // thread into a group and keeps its history.
  router.post('/dms/:dmId/members', requireAuth, async (req, res) => {
    if (!rateLimit(`dm-add:${req.user.id}`, 60, 60_000))
      return fail(res, 429, 'Slow down a moment.');
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    const raw = Array.isArray(req.body?.userIds)
      ? req.body.userIds
      : req.body?.userId
        ? [req.body.userId]
        : [];
    const candidates = [
      ...new Set(raw.map((value) => String(value ?? '')).filter(Boolean)),
    ].filter((id) => id !== req.user.id);
    if (!candidates.length) return fail(res, 400, 'Pick someone to add.');
    const current = await dmMemberIds(dm.id);
    const fresh = candidates.filter((id) => !current.includes(id));
    if (!fresh.length) return fail(res, 409, 'They are already in this group.');
    if (current.length + fresh.length > GROUP_MAX)
      return fail(res, 400, `Group messages hold up to ${GROUP_MAX} people.`);
    for (const userId of fresh) {
      if (!UUID.test(userId)) return fail(res, 400, 'Pick someone from your friend list.');
      const target = await one('SELECT id FROM users WHERE id = $1', [userId]);
      if (!target) return fail(res, 404, 'No such person.');
      if (await isBlockedEither(req.user.id, userId))
        return fail(res, 403, 'You cannot add someone you blocked.');
      if (!(await areFriends(req.user.id, userId)))
        return fail(res, 403, 'You can only add friends to a group.');
      for (const memberId of current) {
        if (await isBlockedEither(userId, memberId))
          return fail(res, 403, 'Someone in this group has blocked that person.');
      }
    }
    const at = now();
    let addedIds = [];
    try {
      addedIds = await tx(async (client) => {
        // Lock the people first, then the conversation row, so a block cannot
        // slip between the member check and the insert. Two adds still cannot
        // pass the ten person limit together or race a conversion.
        await lockUsers(client, [...current, ...fresh]);
        const locked = await client.query('SELECT * FROM dms WHERE id = $1 FOR UPDATE', [dm.id]);
        const row = locked.rows[0];
        if (!row) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
        const existingRows = await client.query(
          'SELECT user_id FROM dm_members WHERE dm_id = $1 ORDER BY joined_at, user_id',
          [dm.id],
        );
        let lockedIds = existingRows.rows.map((item) => item.user_id);
        if (!lockedIds.length) lockedIds = [row.user_a, row.user_b].filter(Boolean);
        const toAdd = fresh.filter((id) => !lockedIds.includes(id));
        if (!toAdd.length) {
          throw Object.assign(new Error('They are already in this group.'), { status: 409 });
        }
        if (lockedIds.length + toAdd.length > GROUP_MAX) {
          throw Object.assign(
            new Error(`Group messages hold up to ${GROUP_MAX} people.`),
            { status: 400 },
          );
        }
        for (const addId of toAdd) {
          const blocked = await client.query(
            `SELECT 1 AS ok FROM blocks
              WHERE (blocker_id = ANY($1::text[]) AND blocked_id = $2)
                 OR (blocked_id = ANY($1::text[]) AND blocker_id = $2)
              LIMIT 1`,
            [lockedIds, addId],
          );
          if (blocked.rows.length) {
            throw Object.assign(new Error('Someone in this group has blocked that person.'), {
              status: 403,
            });
          }
        }
        if (!row.is_group) {
          // A blocked one to one thread must not become a group to get around
          // the block. The pair check runs under the same row lock as the
          // conversion, so a simultaneous block cannot slip in between.
          const pair = [row.user_a, row.user_b].filter(Boolean);
          if (pair.length === 2) {
            const blocked = await client.query(
              `SELECT 1 AS ok FROM blocks
                WHERE (blocker_id = $1 AND blocked_id = $2)
                   OR (blocker_id = $2 AND blocked_id = $1)
                LIMIT 1`,
              [pair[0], pair[1]],
            );
            if (blocked.rows.length) {
              throw Object.assign(new Error('You cannot add people to this conversation.'), {
                status: 403,
              });
            }
          }
          for (let index = 0; index < lockedIds.length; index += 1) {
            await client.query(
              'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
              [dm.id, lockedIds[index], at - lockedIds.length + index],
            );
          }
          await client.query('UPDATE dms SET is_group = TRUE, user_a = NULL, user_b = NULL WHERE id = $1', [
            dm.id,
          ]);
        }
        for (let index = 0; index < toAdd.length; index += 1) {
          await client.query(
            'INSERT INTO dm_members (dm_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
            [dm.id, toAdd[index], at + index],
          );
          // Old history is not new mail for someone who just joined.
          await client.query(
            `INSERT INTO dm_reads (dm_id, user_id, last_read_at) VALUES ($1, $2, $3)
             ON CONFLICT (dm_id, user_id) DO NOTHING`,
            [dm.id, toAdd[index], at],
          );
        }
        return toAdd;
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const updated = await dmById(dm.id);
    await broadcastDmChange(updated);
    for (const userId of addedIds) {
      if (!hasSockets(userId)) {
        void notifyUser(userId, {
          title: req.user.displayName || req.user.username,
          body: updated.name
            ? `Added you to ${updated.name}.`
            : 'Added you to a group message.',
          url: `/dm/${dm.id}`,
          tag: `dm-${dm.id}`,
        });
      }
    }
    res.json(await dmPayload(updated, req.user.id));
  });

  // Leave a group, or remove another member from it.
  router.delete('/dms/:dmId/members/:userId', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group) return fail(res, 400, 'Only group messages can remove people.');
    const targetId = String(req.params.userId ?? '');
    if (!targetId) return fail(res, 404, 'They are not in this group.');
    let outcome;
    try {
      outcome = await removeGroupMember(dm.id, targetId, req.user.id);
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    if (targetId === req.user.id || outcome.gone || !outcome.updated) {
      res.json({ ok: true });
      return;
    }
    res.json(await dmPayload(outcome.updated, req.user.id));
  });

  // Ignore, or a ring that timed out, ends a one to one call for both people.
  // In a group, ignoring only dismisses the local ring; the call goes on.
  router.post('/dms/:dmId/decline-call', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (dm.is_group) {
      sendToUser(req.user.id, { type: 'dm:call-end', dmId: dm.id });
      res.json({ ok: true });
      return;
    }
    for (const id of await dmMemberIds(dm.id)) {
      sendToUser(id, { type: 'dm:call-end', dmId: dm.id });
    }
    res.json({ ok: true });
  });

  router.get('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    // The membership check and the page read do not need each other. A page
    // for a conversation this person cannot see is thrown away.
    const [dm, messages] = await Promise.all([
      dmForUser(req.params.dmId, req.user.id),
      recentDmMessages(req.params.dmId, before, limit),
    ]);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    res.json({ messages, hasMore: messages.length === limit });
  });

  router.post('/dms/:dmId/messages', requireAuth, async (req, res) => {
    const dm = await dmForUser(req.params.dmId, req.user.id);
    if (!dm) return fail(res, 404, 'Conversation not found.');
    if (!dm.is_group && (await isBlockedEither(req.user.id, otherMember(dm, req.user.id))))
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
