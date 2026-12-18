// Guild membership helpers, member payloads and membership-change broadcasts.
import { one, run } from '../db.mjs';
import { noteVoiceEvictions, postEveryPeer } from '../bus.mjs';
import { broadcastGuild, sendToUser } from '../hub.mjs';
import { guildVoiceEntries, invalidateGuildCache, leaveGuildRooms } from '../rooms.mjs';
import { baseBits, namesFromBits } from '../perms.mjs';
import { evictDeniedVoice } from '../realtime/voicePermissions.mjs';
import { announce } from '../realtime/roomAccess.mjs';
import { publicUser } from '../public.mjs';
import { now } from './constants.mjs';

export function membership(guildId, userId) {
  return one(
    'SELECT role, pending_review FROM guild_members WHERE guild_id = $1 AND user_id = $2',
    [guildId, userId],
  );
}

/** Clears the room caches and tells the guild (and the person who left) about it.
 * `roleChangeFor` is true for a role edit that affects everyone, or a user id
 * when only that person's roles changed. Omit it for a join, kick or ban. */
export async function afterMembershipChange(guildId, removedUserId, roleChangeFor) {
  if (removedUserId) {
    // A removed person must not get their old made roles back on a later join.
    await run('DELETE FROM guild_member_roles WHERE guild_id = $1 AND user_id = $2', [
      guildId,
      removedUserId,
    ]);
  }
  invalidateGuildCache(removedUserId ?? undefined);
  if (roleChangeFor) {
    await evictDeniedVoice(guildId, {
      userId: typeof roleChangeFor === 'string' ? roleChangeFor : undefined,
    });
  }
  await broadcastGuild(guildId, {
    type: 'guild:members',
    guildId,
    ...(roleChangeFor ? { roleChange: true } : {}),
    ...(typeof roleChangeFor === 'string' ? { userId: roleChangeFor } : {}),
  });
  if (removedUserId) {
    // A kicked member must leave this server's voice, but a call in another
    // server stays open. The removed member is already out of the member list,
    // so send their own leave event directly; otherwise their client stays in
    // the call until the socket closes.
    const captured = await guildVoiceEntries(guildId, removedUserId);
    const leftRooms = await leaveGuildRooms(removedUserId, guildId);
    noteVoiceEvictions(leftRooms.length);
    for (const entry of captured.entries) {
      const payload = {
        type: 'voice:leave',
        channelId: entry.channelId,
        userId: removedUserId,
      };
      await announce(entry.channelId, payload, removedUserId);
      sendToUser(removedUserId, payload);
    }
    // Another machine may hold this person's voice seat.
    void postEveryPeer('/internal/evict-voice', { guildId, userId: removedUserId }).catch(
      () => undefined,
    );
    sendToUser(removedUserId, { type: 'guild:removed', guildId });
  }
}

export function memberPayload(row, roleIds = [], bits = null) {
  const total = bits ?? baseBits(row.role);
  const nickname = row.nickname ? String(row.nickname) : null;
  return {
    ...publicUser(row),
    displayName: nickname || row.display_name,
    nickname,
    role: row.role,
    roleIds,
    permissions: namesFromBits(total),
    lastSeenAt: row.last_seen ?? null,
    timeoutUntil: Number(row.timeout_until) || null,
  };
}

/** The end of a member's timeout, or 0 when they have none. */
export async function memberTimeout(guildId, userId) {
  const row = await one(
    'SELECT until FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 AND until > $3',
    [guildId, userId, now()],
  );
  return Number(row?.until) || 0;
}
