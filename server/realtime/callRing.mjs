// Ring targets for a new DM or group call, plus the missed-call timer.

import crypto from 'node:crypto';
import { all, run } from '../db.mjs';
import { hasSockets, sendToUser } from '../hub.mjs';
import { notifyUser } from '../push.mjs';
import { roomMembersAll } from '../rooms.mjs';
import { RING_TIMEOUT_MS } from './state.mjs';

/**
 * Ring the people who can answer this call. In a group call the first caller
 * starts a timer, and the server records a missed call for each member who is
 * still absent when it ends.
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
  if (dm.is_group && targets.length > 0) {
    const dmId = dm.id;
    const timer = setTimeout(async () => {
      try {
        const present = await roomMembersAll(roomId);
        // The caller ended the call before the ring ran out.
        if (present.length === 0) return;
        const stillThere = new Set(present);
        const absent = targets.filter((id) => !stillThere.has(id));
        if (absent.length === 0) return;
        const memberRows = await all(
          'SELECT user_id FROM dm_members WHERE dm_id = $1 AND user_id = ANY($2::text[])',
          [dmId, absent],
        );
        const members = new Set(memberRows.map((row) => row.user_id));
        const at = Date.now();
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
          sendToUser(targetId, {
            type: 'dm:missed',
            dmId,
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
      } catch (error) {
        console.error('[ring] missed call', error?.message ?? error);
      }
    }, RING_TIMEOUT_MS);
    timer.unref?.();
  }
}
