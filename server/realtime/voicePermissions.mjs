// Remove voice seats when a channel or role change takes view access away.
import { noteVoiceEvictions, postEveryPeer } from '../bus.mjs';
import { sendToUser } from '../hub.mjs';
import { forgetPermissions } from '../perms.mjs';
import { guildVoiceEntries, leaveRoom, roomMembers } from '../rooms.mjs';
import { freshVoiceAudience, freshVoiceChannelAccess } from './voiceAccess.mjs';
import { announce } from './roomAccess.mjs';

/** Current viewers for each named channel, read before a room or server is deleted. */
export async function freshVoiceAudiences(guildId, channelIds) {
  const audiences = new Map();
  for (const channelId of new Set(channelIds)) {
    audiences.set(channelId, await freshVoiceAudience(guildId, channelId));
  }
  return audiences;
}

/** Recheck live seats after the database change, before the response. */
export async function evictDeniedVoice(guildId, { channelId, userId } = {}) {
  forgetPermissions();
  const captured = await guildVoiceEntries(guildId, userId ?? null);
  const denied = [];
  const seen = new Set();
  for (const entry of captured.entries) {
    if (channelId && entry.channelId !== channelId) continue;
    if (await freshVoiceChannelAccess(entry.channelId, entry.userId)) continue;
    const hadSeat = roomMembers(entry.channelId).includes(entry.userId);
    leaveRoom(entry.channelId, entry.userId);
    if (hadSeat) noteVoiceEvictions(1);
    const key = `${entry.channelId}:${entry.userId}`;
    if (!seen.has(key)) {
      seen.add(key);
      denied.push({ roomId: entry.channelId, userId: entry.userId });
    }
    const payload = { type: 'voice:leave', channelId: entry.channelId, userId: entry.userId };
    // Only current viewers may hear a hidden room event. The person losing
    // access needs their own event even though they cannot view it any more.
    await announce(entry.channelId, payload, entry.userId);
    sendToUser(entry.userId, payload);
  }
  if (denied.length > 0) {
    await postEveryPeer(
      '/internal/evict-voice-seats',
      { seats: denied },
      { tries: 1, timeout: 1_500 },
    ).catch(() => undefined);
  }
}
