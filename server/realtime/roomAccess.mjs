// Voice room rules: who may join, who hears room events, and call state.

import { all, one } from '../db.mjs';
import { sendToUser, sendToUsers } from '../hub.mjs';
import { suspensionActive } from '../suspension.mjs';
import { freshVoiceAudience, freshVoiceChannelAccess } from './voiceAccess.mjs';
import { dmById, dmForUser, dmMemberIds, otherMember } from '../dm.mjs';
import { isBlockedEither } from '../friends.mjs';
import { guildIdForChannel, roomMembersAll } from '../rooms.mjs';

const DM_ROOM_PREFIX = 'dm:';
const HANGOUT_ROOM_PREFIX = 'hangout:';

/** A room is a channel id, `dm:<dmId>` for a call, or `hangout:<id>`. */
export function isDmRoom(roomId) {
  return roomId.startsWith(DM_ROOM_PREFIX);
}

function isHangoutRoom(roomId) {
  return roomId.startsWith(HANGOUT_ROOM_PREFIX);
}

function dmIdOf(roomId) {
  return roomId.slice(DM_ROOM_PREFIX.length);
}

function hangoutIdOf(roomId) {
  return roomId.slice(HANGOUT_ROOM_PREFIX.length);
}

/** True while a timeout in this server blocks voice and typing. */
export async function memberTimedOut(guildId, userId) {
  const row = await one(
    'SELECT 1 AS n FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 AND until > $3',
    [guildId, userId, Date.now()],
  );
  return Boolean(row);
}

/**
 * Who may be in this room. Null means no. A channel needs membership of its
 * guild; a dm call needs the caller to be one of the two people in the thread.
 */
export async function roomContext(roomId, userId) {
  // Sockets can outlive a suspension while the close is travelling to peers.
  // Do not trust the user object captured at socket handshake time.
  const user = await one('SELECT suspended_at, suspended_until FROM users WHERE id = $1', [userId]);
  if (!user || suspensionActive(user)) return null;
  if (isDmRoom(roomId)) {
    const dm = await dmForUser(dmIdOf(roomId), userId);
    if (!dm) return null;
    if (!dm.is_group && dm.request_state !== 'accepted') return null;
    // A block also ends calling in a one to one thread. Groups stay reachable
    // for the other members even when two of them have blocked each other.
    if (!dm.is_group) {
      const peerId = otherMember(dm, userId);
      if (peerId && (await isBlockedEither(userId, peerId))) return null;
    }
    return { dm };
  }
  if (isHangoutRoom(roomId)) {
    // A hangout call is open only to the people in that hangout, and nobody
    // may join a hangout that holds someone who blocked them. The row is the
    // whole rule; there are no channel overrides to ask about.
    const hangoutId = hangoutIdOf(roomId);
    const member = await one(
      'SELECT 1 AS ok FROM hangout_members WHERE hangout_id = $1 AND user_id = $2',
      [hangoutId, userId],
    );
    if (!member) return null;
    const blocked = await one(
      `SELECT 1 AS ok
         FROM hangout_members hm
         JOIN blocks b
           ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
           OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
        WHERE hm.hangout_id = $1 AND hm.user_id <> $2
        LIMIT 1`,
      [hangoutId, userId],
    );
    return blocked ? null : { hangoutId };
  }
  // RTC and join decisions must not use the 15-second permission cache.
  const access = await freshVoiceChannelAccess(roomId, userId);
  if (!access) return null;
  if (await memberTimedOut(access.guildId, userId)) return { timeout: true };
  return access;
}

/** Sends a voice event to the right audience: a guild, or the two people in a dm. */
export async function announce(roomId, payload, exceptUserId) {
  if (isDmRoom(roomId)) {
    const dm = await dmById(dmIdOf(roomId));
    if (!dm) return;
    for (const id of await dmMemberIds(dm.id)) {
      if (id !== exceptUserId) sendToUser(id, payload);
    }
    return;
  }
  if (isHangoutRoom(roomId)) {
    const actor = String(payload.userId ?? exceptUserId ?? '');
    const rows = await all(
      `SELECT hm.user_id FROM hangout_members hm
        WHERE hm.hangout_id = $1
          AND ($2 = '' OR NOT EXISTS (
            SELECT 1 FROM blocks b
             WHERE (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
          ))`,
      [hangoutIdOf(roomId), actor],
    );
    for (const row of rows) {
      if (row.user_id !== exceptUserId) sendToUser(row.user_id, payload);
    }
    return;
  }
  const guildId = await guildIdForChannel(roomId);
  // Only people who can see the room hear about it. A hidden voice room must
  // not show its members to a denied member.
  if (guildId) {
    const allowed = (await freshVoiceAudience(guildId, roomId))
      .filter((id) => id !== exceptUserId);
    sendToUsers(allowed, payload);
  }
}

export async function endCallIfEmpty(roomId, { leftOnPurpose = true } = {}) {
  if (!isDmRoom(roomId)) return;
  const dm = await dmById(dmIdOf(roomId));
  if (!dm) return;
  // A group call stays open while anyone is in the room. A one to one call
  // ends for both when either person deliberately leaves, so the other is not
  // left in it alone. A dropped socket keeps the room while the other person
  // is still there, so a reconnect inside the grace window can rejoin.
  const present = (await roomMembersAll(roomId)).length;
  const keepOpen = dm.is_group ? present > 0 : leftOnPurpose ? present > 1 : present > 0;
  if (keepOpen) return;
  for (const id of await dmMemberIds(dm.id)) sendToUser(id, { type: 'dm:call-end', dmId: dm.id });
}

/** Tells every group member whether a call is open and how many are in it. */
export async function syncCallActive(roomId) {
  if (!isDmRoom(roomId)) return;
  const dm = await dmById(dmIdOf(roomId));
  if (!dm || !dm.is_group) return;
  const count = (await roomMembersAll(roomId)).length;
  const payload = {
    type: 'dm:call-active',
    dmId: dm.id,
    channelId: roomId,
    active: count > 0,
    count,
  };
  for (const id of await dmMemberIds(dm.id)) sendToUser(id, payload);
}
