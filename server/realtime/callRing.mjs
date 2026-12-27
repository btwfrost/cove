// Ring targets for a new DM or group call, plus the missed-call timer.

import crypto from 'node:crypto';
import { all, one, tx } from '../db.mjs';
import { hasSockets, sendToUser } from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { roomMembersAll, roomSnapshotAll } from '../rooms.mjs';
import { otherMember } from '../dm.mjs';
import { RING_TIMEOUT_MS } from './state.mjs';

// Calls rung on this machine, keyed by room and caller. The timer records a
// missed call at 30 seconds, and a caller who hangs up first records it early.
const activeRings = new Map();

function ringKey(roomId, userId) {
  return `${roomId}:${userId}`;
}

/**
 * Remembers who is in a DM or group call across machines. A ring timer or a
 * hang-up can land on a different machine than the join, so "was this call
 * answered?" must not depend on one process's memory. The first person in an
 * empty room starts a new call and moves the session start forward; a join at
 * or after that time proves the call was answered. Old joins stay behind the
 * new start time, so a rejoin never wipes proof of an answered call.
 */
export async function noteDmCallJoin({ roomId, userId, joinedAt, first = false }) {
  const seatAt = Number(joinedAt) || Date.now();
  try {
    await tx(async (client) => {
      if (first) {
        await client.query(
          `INSERT INTO dm_call_sessions (room_id, caller_id, started_at) VALUES ($1, $2, $3)
           ON CONFLICT (room_id) DO UPDATE SET caller_id = EXCLUDED.caller_id, started_at = EXCLUDED.started_at`,
          [roomId, userId, seatAt],
        );
      }
      await client.query(
        `INSERT INTO dm_call_joins (room_id, user_id, joined_at) VALUES ($1, $2, $3)
         ON CONFLICT (room_id, user_id) DO UPDATE SET joined_at = EXCLUDED.joined_at`,
        [roomId, userId, seatAt],
      );
    });
  } catch (error) {
    console.error('[call] join record', error?.message ?? error);
  }
}

/** Targets that have not joined this call yet. Joined targets answered it. */
async function unansweredTargets(roomId, targets) {
  if (!targets.length) return [];
  const rows = await all(
    `SELECT j.user_id FROM dm_call_joins j
       JOIN dm_call_sessions s ON s.room_id = j.room_id
      WHERE j.room_id = $1 AND j.user_id = ANY($2::text[]) AND j.joined_at >= s.started_at`,
    [roomId, targets],
  );
  const joined = new Set(rows.map((row) => row.user_id));
  return targets.filter((id) => !joined.has(id));
}

function callerView(user) {
  const username = user.username || '';
  return {
    id: user.id,
    username,
    displayName: user.displayName || username || 'Someone',
    avatarColor: user.avatarColor || '#5865f2',
    avatarUrl: user.avatarUrl ?? null,
  };
}

/**
 * Stores one missed-call row for each target that has not been recorded since
 * the call started, then tells that person. The time check stops a decline, a
 * cancel and the 30 second timeout from writing the same missed call twice.
 */
export async function recordMissedCalls({ dm, targets, caller, since = 0 }) {
  const dmId = dm.id;
  const callerId = caller.id;
  const wanted = [...new Set((targets || []).filter((id) => id && id !== callerId))];
  if (!wanted.length) return [];
  const memberRows = await all(
    'SELECT user_id FROM dm_members WHERE dm_id = $1 AND user_id = ANY($2::text[])',
    [dmId, wanted],
  );
  const members = new Set(memberRows.map((row) => row.user_id));
  if (dm.user_a) members.add(dm.user_a);
  if (dm.user_b) members.add(dm.user_b);
  const view = callerView(caller);
  const at = Date.now();
  // One transaction and a lock per target make the check and insert atomic.
  // A decline, caller hang-up and timeout can arrive together on two machines.
  const recorded = await tx(async (client) => {
    const rows = [];
    for (const targetId of wanted) {
      if (!members.has(targetId)) continue;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [
        `missed:${dmId}:${targetId}:${callerId}`,
      ]);
      // The target joined this call on some machine, so the call was answered.
      // A later hang-up or a dropped socket must not record a missed call.
      const joined = await client.query(
        `SELECT 1 FROM dm_call_joins j
           JOIN dm_call_sessions s ON s.room_id = j.room_id
          WHERE j.room_id = $1 AND j.user_id = $2 AND j.joined_at >= s.started_at
          LIMIT 1`,
        [`dm:${dmId}`, targetId],
      );
      if (joined.rows.length > 0) continue;
      if (since > 0) {
        const recent = await client.query(
          `SELECT id FROM dm_missed_calls
            WHERE dm_id = $1 AND user_id = $2 AND caller_id = $3 AND created_at >= $4
            LIMIT 1`,
          [dmId, targetId, callerId, since],
        );
        if (recent.rows.length > 0) continue;
      }
      const id = crypto.randomUUID();
      await client.query(
        'INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [id, dmId, targetId, callerId, at],
      );
      await client.query('DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2', [
        targetId,
        at - 7 * 24 * 60 * 60_000,
      ]);
      rows.push({ targetId, id });
    }
    return rows;
  });
  // Tell people only after every row is committed, so a reader woken by one
  // event cannot miss a row still being inserted for another member.
  for (const { targetId, id } of recorded) {
    sendToUser(targetId, {
      type: 'dm:missed',
      dmId,
      group: Boolean(dm.is_group),
      missed: {
        id,
        dmId,
        createdAt: at,
        caller: view,
      },
    });
  }
  return recorded;
}

/** A target joined the call, so a later caller hang-up is not a missed call. */
export function markCallAnswered(roomId, userId) {
  for (const entry of activeRings.values()) {
    if (entry.roomId === roomId && entry.userId !== userId) entry.answered = true;
  }
}

/**
 * The caller left before the ring ran out. Record the missed call for every
 * target that is still absent and stop the 30 second timer.
 */
export async function cancelRingOnLeave({ roomId, dm, user, present = [] }) {
  if (!dm) return false;
  const key = ringKey(roomId, user.id);
  const entry = activeRings.get(key);
  let targets;
  let since = 0;
  if (entry) {
    activeRings.delete(key);
    clearTimeout(entry.timer);
    if (entry.answered) return true;
    targets = entry.targets;
    since = entry.since;
  } else {
    // A reconnect can move the caller to another machine without the timer.
    // The shared session names the caller and start of this call, so a callee
    // who leaves last is not mistaken for an unanswered caller.
    if (dm.is_group) return false;
    const session = await one(
      'SELECT caller_id, started_at FROM dm_call_sessions WHERE room_id = $1',
      [roomId],
    ).catch(() => null);
    if (!session || session.caller_id !== user.id) return false;
    if (present.some((id) => id !== user.id)) return false;
    targets = [otherMember(dm, user.id)].filter(Boolean);
    since = Number(session.started_at) || 0;
    if (!since) {
      const seat = (await roomSnapshotAll(true).catch(() => [])).find(
        (item) => item.channelId === roomId && item.userId === user.id,
      );
      since = Number(seat?.joinedAt) || 0;
    }
  }
  const here = new Set(present);
  const absent = (targets || []).filter((id) => id && id !== user.id && !here.has(id));
  if (!absent.length) return true;
  await recordMissedCalls({ dm, targets: absent, caller: user, since });
  return true;
}

/**
 * Ring the people who can answer this call. The server starts a timer, and
 * records a missed call for each target who is still absent when it ends.
 * This covers group calls and one to one calls, so a missed ring is stored
 * even when the other person has no open socket.
 */
export async function ringCallTargets({ roomId, dm, targets, user }) {
  const userId = user.id;
  // Group calls respect Do Not Disturb. A direct call always rings the one
  // person it is for, even when their status is Do Not Disturb.
  const statuses = new Map(
    targets.length
      ? (
          await all('SELECT id, status FROM users WHERE id = ANY($1::text[])', [targets])
        ).map((row) => [row.id, row.status])
      : [],
  );
  for (const targetId of targets) {
    if (dm.is_group && statuses.get(targetId) === 'dnd') continue;
    sendToUser(targetId, {
      type: 'dm:call',
      dmId: dm.id,
      channelId: roomId,
      group: Boolean(dm.is_group),
      from: {
        id: userId,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl ?? null,
        avatarColor: user.avatarColor,
      },
      at: Date.now(),
    });
    // A closed tab or a phone in a pocket still rings. A calm tab already
    // shows the call card, so it does not get a second alert.
    if (!hasSockets(targetId))
      void notifyUser(targetId, {
        title: 'Incoming call',
        body: `${user.displayName} is calling you`,
        url: `/dm/${dm.id}`,
        tag: `call-${dm.id}`,
      });
  }
  if (targets.length > 0) {
    const dmId = dm.id;
    const callerSeat = (await roomSnapshotAll(true)).find(
      (entry) => entry.channelId === roomId && entry.userId === userId,
    );
    const ringJoinedAt = Number(callerSeat?.joinedAt) || 0;
    const key = ringKey(roomId, userId);
    const entry = {
      roomId,
      userId,
      dm,
      targets: [...targets],
      since: ringJoinedAt,
      answered: false,
      timer: null,
    };
    const timer = setTimeout(async () => {
      if (activeRings.get(key) === entry) activeRings.delete(key);
      try {
        const present = await roomMembersAll(roomId);
        // The caller ended the call before the ring ran out.
        if (present.length === 0) return;
        if (ringJoinedAt > 0) {
          const callerNow = (await roomSnapshotAll(true)).find(
            (entry) => entry.channelId === roomId && entry.userId === userId,
          );
          // The caller left and joined again. The newer call has its own
          // timer, so this old timer must not record a second missed call.
          if (!callerNow || Number(callerNow.joinedAt) !== ringJoinedAt) return;
        }
        const stillThere = new Set(present);
        const absent = targets.filter((id) => !stillThere.has(id));
        if (absent.length === 0) return;
        // A target who joined earlier answered the call. A socket drop after
        // the answer is not a missed call and must not end it as a timeout.
        const missed = await unansweredTargets(roomId, absent);
        if (missed.length === 0) return;
        await recordMissedCalls({ dm, targets: missed, caller: user, since: ringJoinedAt });
        if (!dm.is_group) {
          // End the unanswered one to one call for both people, so the caller
          // stops ringing and a reload cannot restore a dead ring.
          const recipients = new Set(
            (
              await all('SELECT user_id FROM dm_members WHERE dm_id = $1', [dmId])
            ).map((row) => row.user_id),
          );
          if (dm.user_a) recipients.add(dm.user_a);
          if (dm.user_b) recipients.add(dm.user_b);
          for (const recipientId of recipients) {
            sendToUser(recipientId, { type: 'dm:call-end', dmId, timeout: true });
          }
        }
      } catch (error) {
        console.error('[ring] missed call', error?.message ?? error);
      }
    }, RING_TIMEOUT_MS);
    timer.unref?.();
    entry.timer = timer;
    activeRings.set(key, entry);
  }
}
