import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { sendToUser } from '../../hub.mjs';
import {
  isBlockedEither,
  friendshipBetween,
  relationFor,
  requestsFor,
  friendList,
  blockedList,
} from '../../friends.mjs';
import { plainText } from '../../text.mjs';
import { publicUser, publicUserFromSession } from '../../public.mjs';

/** Friends, blocks and user search. */
export function registerSocial(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    lockUsers,
    removeGroupMemberInTx,
    publishGroupRemoval,
    clearDmVoice,
  } = ctx;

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
      await clearDmVoice(call.id, [req.user.id, targetId]);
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
}
