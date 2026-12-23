import { one, tx, run } from '../../db.mjs';
import { sendToUser } from '../../hub.mjs';
import { areFriends, isBlockedEither } from '../../friends.mjs';
import { dmList, dmPayload, openDm } from '../../dm.mjs';
import { publicUserFromSession } from '../../public.mjs';
import { roomSnapshotAll } from '../../rooms.mjs';
import { RING_TIMEOUT_MS } from '../../realtime/state.mjs';

/** Opening a direct message, message requests and listing conversations. */
export function registerConversations(router, ctx) {
  const { requireAuth, fail, rateLimit, now } = ctx;

  async function publishDmChange(dm, userIds) {
    for (const userId of [...new Set(userIds.filter(Boolean))]) {
      const view = await dmPayload(dm, userId);
      sendToUser(userId, {
        type: 'dm:change',
        dmId: dm.id,
        dm: view.dm,
        unread: view.unread,
      });
    }
  }

  router.post('/dms', requireAuth, async (req, res) => {
    const peerId = String(req.body?.userId ?? '');
    if (!peerId) return fail(res, 400, 'Pick someone.');
    if (peerId === req.user.id) return fail(res, 400, 'You cannot message yourself.');
    const peer = await one('SELECT * FROM users WHERE id = $1', [peerId]);
    if (!peer) return fail(res, 404, 'No such person.');
    if (await isBlockedEither(req.user.id, peerId))
      return fail(res, 403, 'You cannot message this person.');

    const friends = await areFriends(req.user.id, peerId);
    const existing = await one(
      `SELECT * FROM dms WHERE is_group = FALSE
        AND ((user_a = $1 AND user_b = $2) OR (user_a = $2 AND user_b = $1))`,
      [req.user.id, peerId],
    );
    if (existing) {
      // A pending request becomes a normal conversation as soon as the two
      // people are friends, or when the recipient chooses to accept it.
      if (existing.request_state === 'pending' && friends) {
        const accepted = await one(
          `UPDATE dms SET request_state = 'accepted', requested_by = NULL, requested_at = NULL
            WHERE id = $1 AND request_state = 'pending' RETURNING *`,
          [existing.id],
        );
        if (accepted) await publishDmChange(accepted, [req.user.id, peerId]);
        return res.status(201).json(await dmPayload(accepted ?? existing, req.user.id));
      }
      return res.status(201).json(await dmPayload(existing, req.user.id));
    }

    if (!friends) {
      const denied = await one(
        'SELECT 1 AS ok FROM dm_request_denials WHERE requester_id = $1 AND recipient_id = $2',
        [req.user.id, peerId],
      );
      if (denied) {
        return fail(res, 403, 'You cannot send a message request to this person.');
      }
      const shared = await one(
        `SELECT 1 AS ok
           FROM guild_members a
           JOIN guild_members b ON b.guild_id = a.guild_id
          WHERE a.user_id = $1 AND b.user_id = $2
          LIMIT 1`,
        [req.user.id, peerId],
      );
      if (!shared) {
        return fail(res, 403, 'You can only message friends or people in your servers.');
      }
      if (!rateLimit(`dm-request:${req.user.id}`, 20, 60 * 60_000)) {
        return fail(res, 429, 'Too many message requests. Wait a moment.');
      }
      const dm = await openDm(req.user.id, peerId, req.user.id);
      // The recipient sees the request only after the first message arrives.
      return res.status(201).json(await dmPayload(dm, req.user.id));
    }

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

  router.post('/dms/:dmId/accept', requireAuth, async (req, res) => {
    const dm = await one('SELECT * FROM dms WHERE id = $1 AND is_group = FALSE', [
      req.params.dmId,
    ]);
    if (!dm || dm.request_state !== 'pending') {
      return fail(res, 404, 'Message request not found.');
    }
    if (dm.user_a !== req.user.id && dm.user_b !== req.user.id) {
      return fail(res, 404, 'Message request not found.');
    }
    if (dm.requested_by === req.user.id) {
      return fail(res, 403, 'Only the person who received the request can accept it.');
    }
    const accepted = await one(
      `UPDATE dms SET request_state = 'accepted', requested_by = NULL, requested_at = NULL
        WHERE id = $1 AND request_state = 'pending' RETURNING *`,
      [dm.id],
    );
    if (!accepted) return fail(res, 404, 'Message request not found.');
    await publishDmChange(accepted, [req.user.id, dm.requested_by]);
    res.json(await dmPayload(accepted, req.user.id));
  });

  router.post('/dms/:dmId/decline', requireAuth, async (req, res) => {
    let declined;
    try {
      declined = await tx(async (client) => {
        const locked = await client.query(
          'SELECT * FROM dms WHERE id = $1 AND is_group = FALSE FOR UPDATE',
          [req.params.dmId],
        );
        const row = locked.rows[0];
        if (!row || row.request_state !== 'pending' || (row.user_a !== req.user.id && row.user_b !== req.user.id)) {
          throw Object.assign(new Error('Message request not found.'), { status: 404 });
        }
        if (row.requested_by === req.user.id) {
          throw Object.assign(
            new Error('Only the person who received the request can decline it.'),
            { status: 403 },
          );
        }
        if (row.requested_by) {
          await client.query(
            `INSERT INTO dm_request_denials (requester_id, recipient_id, created_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (requester_id, recipient_id) DO UPDATE SET created_at = EXCLUDED.created_at`,
            [row.requested_by, req.user.id, now()],
          );
        }
        await client.query('DELETE FROM dms WHERE id = $1', [row.id]);
        return row;
      });
    } catch (error) {
      if (error?.status) return fail(res, error.status, error.message);
      throw error;
    }
    const event = {
      type: 'dm:removed',
      dmId: declined.id,
      reason: 'request-declined',
      silent: true,
    };
    if (declined.requested_by) sendToUser(declined.requested_by, event);
    sendToUser(req.user.id, event);
    res.json({ ok: true });
  });

  router.get('/dms', requireAuth, async (req, res) => {
    const list = await dmList(req.user.id);
    // Calls live in the voice rooms. Send a snapshot with the DM list so a
    // reload, reconnect, or late open still shows the Join card, the open-call
    // state, or an incoming one to one ring even when socket events were lost.
    const rooms = new Map();
    for (const entry of await roomSnapshotAll(true)) {
      const channel = String(entry.channelId);
      if (!channel.startsWith('dm:')) continue;
      let members = rooms.get(channel);
      if (!members) rooms.set(channel, (members = new Map()));
      if (!members.has(entry.userId)) {
        members.set(entry.userId, Number(entry.joinedAt) || 0);
      }
    }
    res.json({
      dms: list.map((entry) => {
        const members = rooms.get(`dm:${entry.dm.id}`);
        const count = members?.size ?? 0;
        if (entry.dm.isGroup) {
          return { ...entry, activeCall: { count } };
        }
        const callerJoinedAt = members ? Number([...members.values()][0]) || 0 : 0;
        // A quiet name left in the room after a finished call is not a ring.
        const freshRing =
          callerJoinedAt <= 0 || Date.now() - callerJoinedAt < RING_TIMEOUT_MS + 1_000;
        const ringing =
          count === 1 &&
          members &&
          !members.has(req.user.id) &&
          entry.dm.peer &&
          entry.dm.requestState !== 'pending' &&
          req.user.status !== 'dnd' &&
          freshRing;
        return ringing ? { ...entry, activeCall: { count, ringing: true } } : entry;
      }),
    });
  });
}
