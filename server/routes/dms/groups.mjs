import crypto from 'node:crypto';
import { one, run, tx } from '../../db.mjs';
import { hasSockets, sendToUser } from '../../hub.mjs';
import { notifyUser } from '../../push.mjs';
import { publicUser } from '../../public.mjs';
import { areFriends, isBlockedEither } from '../../friends.mjs';
import { dmById, dmForUser, dmMemberIds, dmPayload, otherMember } from '../../dm.mjs';
import { roomMembersAll, roomSnapshotAll } from '../../rooms.mjs';
import { recordMissedCalls } from '../../realtime/callRing.mjs';

/** Group creation, naming, membership changes and declining calls. */
export function registerGroups(router, ctx) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    UUID,
    GROUP_MAX,
    groupName,
    lockUsers,
    broadcastDmChange,
    removeGroupMember,
  } = ctx;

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
    if (!dm.is_group && dm.request_state === 'pending') {
      return fail(res, 400, 'Accept this message request before adding people.');
    }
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
    // Ignoring a ring is a missed call. Record it once while a caller is
    // still in the room, using the caller seat start so a timeout or a
    // caller hang-up cannot add a duplicate row later.
    const roomId = `dm:${dm.id}`;
    try {
      const present = await roomMembersAll(roomId).catch(() => []);
      if (!present.includes(req.user.id)) {
        const callers = present.filter((id) => id !== req.user.id);
        const callerId = dm.is_group ? callers[0] : (otherMember(dm, req.user.id) || callers[0]);
        if (callerId && callers.includes(callerId)) {
          const row = await one('SELECT * FROM users WHERE id = $1', [callerId]);
          const caller = row
            ? publicUser(row)
            : { id: callerId, username: '', displayName: 'Someone' };
          const seats = await roomSnapshotAll(true).catch(() => []);
          const seat = seats.find(
            (entry) => entry.channelId === roomId && entry.userId === callerId,
          );
          await recordMissedCalls({
            dm,
            targets: [req.user.id],
            caller,
            since: Number(seat?.joinedAt) || 0,
          });
        }
      }
    } catch (error) {
      console.error('[decline-call] missed call', error?.message ?? error);
    }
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
}
