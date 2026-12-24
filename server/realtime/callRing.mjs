// Ring targets for a new DM or group call, plus the missed-call timer.

import crypto from 'node:crypto';
import { all, run } from '../db.mjs';
import { hasSockets, sendToUser } from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { roomMembersAll, roomSnapshotAll } from '../rooms.mjs';
import { RING_TIMEOUT_MS } from './state.mjs';

/**
 * Ring the people who can answer this call. The server starts a timer, and
 * records a missed call for each target who is still absent when it ends.
 * This covers group calls and one to one calls, so a missed ring is stored
 * even when the other person has no open socket.
 */
export async function ringCallTargets({ roomId, dm, targets, user }) {
  const userId = user.id;
  // People on Do Not Disturb still see the open call card, but their tabs and
  // phones do not ring.
  const statuses = new Map(
    targets.length
      ? (
          await all('SELECT id, status FROM users WHERE id = ANY($1::text[])', [targets])
        ).map((row) => [row.id, row.status])
      : [],
  );
  for (const targetId of targets) {
    if (statuses.get(targetId) === 'dnd') continue;
    sendToUser(targetId, {
      type: 'dm:call',
      dmId: dm.id,
      channelId: roomId,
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
    const timer = setTimeout(async () => {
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
        const memberRows = await all(
          'SELECT user_id FROM dm_members WHERE dm_id = $1 AND user_id = ANY($2::text[])',
          [dmId, absent],
        );
        const members = new Set(memberRows.map((row) => row.user_id));
        const at = Date.now();
        // Write every missed-call row before telling anyone, so a reader woken
        // by one member's event cannot miss a row still being inserted for
        // another member.
        const recorded = [];
        for (const targetId of absent) {
          if (!members.has(targetId)) continue;
          const id = crypto.randomUUID();
          await run(
            'INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at) VALUES ($1, $2, $3, $4, $5)',
            [id, dmId, targetId, userId, at],
          );
          await run('DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2', [
            targetId,
            at - 7 * 24 * 60 * 60_000,
          ]);
          recorded.push({ targetId, id });
        }
        for (const { targetId, id } of recorded) {
          sendToUser(targetId, {
            type: 'dm:missed',
            dmId,
            group: Boolean(dm.is_group),
            missed: {
              id,
              dmId,
              createdAt: at,
              caller: {
                id: userId,
                username: user.username,
                displayName: user.displayName || user.username,
                avatarColor: user.avatarColor ?? '#5865f2',
                avatarUrl: user.avatarUrl ?? null,
              },
            },
          });
        }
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
  }
}
