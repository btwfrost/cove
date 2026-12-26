import { all, one } from './db.mjs';
import { forgetRemoteVoice, remoteVoiceMembers } from './bus.mjs';
import { deleteSfuRoom, removeSfuParticipant } from './sfuAdmin.mjs';

const MAX_PARTICIPANTS = 8;
const MAX_STAGE_PARTICIPANTS = 16;
const MAX_STAGE_SPEAKERS = 8;

/** @type {Map<string, Map<string, { muted: boolean, deafened: boolean, joinedAt: number, stageRole: 'speaker'|'listener'|null, handRaised: boolean, handRaisedAt: number|null }>>} */
export const voiceRooms = new Map();

export function roomSnapshot(includeJoinedAt = false) {
  const out = [];
  for (const [channelId, users] of voiceRooms) {
    for (const [userId, state] of users) {
      const common = {
        channelId,
        userId,
        muted: state.muted,
        deafened: state.deafened,
        stageRole: state.stageRole ?? null,
        handRaised: Boolean(state.handRaised),
        handRaisedAt: Number.isFinite(state.handRaisedAt) ? state.handRaisedAt : null,
      };
      out.push(includeJoinedAt ? { ...common, joinedAt: state.joinedAt } : common);
    }
  }
  return out;
}

export function roomMembers(channelId) {
  const room = voiceRooms.get(channelId);
  if (!room) return [];
  return [...room.keys()];
}

/** Everyone in the room, here and on the other machines. */
export async function roomMembersAll(channelId) {
  const ids = new Set(roomMembers(channelId));
  for (const entry of await remoteVoiceMembers()) {
    if (entry.channelId === channelId) ids.add(entry.userId);
  }
  return [...ids];
}

/** Local members plus peer members, one entry per person per room. */
export async function roomSnapshotAll(includeJoinedAt = false) {
  const seen = new Set();
  const out = [];
  for (const entry of [...roomSnapshot(includeJoinedAt), ...(await remoteVoiceMembers())]) {
    const key = `${entry.channelId}:${entry.userId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** Leaves voice only in one server. A kick elsewhere must not drop other calls. */
export async function leaveGuildRooms(userId, guildId) {
  const left = [];
  for (const [channelId, users] of voiceRooms) {
    if (!users.has(userId)) continue;
    if ((await guildIdForChannel(channelId)) !== guildId) continue;
    users.delete(userId);
    if (users.size === 0) voiceRooms.delete(channelId);
    left.push(channelId);
    void removeSfuParticipant(channelId, userId);
  }
  return left;
}

/** Empties every local voice room that belongs to a deleted server. */
export async function leaveGuildRoomsAll(guildId) {
  const left = [];
  const rooms = new Set();
  for (const [channelId, users] of voiceRooms) {
    if ((await guildIdForChannel(channelId)) !== guildId) continue;
    rooms.add(channelId);
    for (const userId of [...users.keys()]) {
      left.push({ channelId, userId });
      void removeSfuParticipant(channelId, userId);
    }
    voiceRooms.delete(channelId);
  }
  for (const channelId of rooms) void deleteSfuRoom(channelId);
  return left;
}

/**
 * Every voice seat in a server, across this machine and the others. Call
 * before deleting channels or the guild, because the lookups read those rows.
 */
export async function guildVoiceEntries(guildId, userId = null) {
  const rows = await all(
    "SELECT id FROM channels WHERE guild_id = $1 AND type IN ('voice', 'stage')",
    [guildId],
  );
  const channelIds = new Set(rows.map((row) => row.id));
  forgetRemoteVoice();
  const entries = (await roomSnapshotAll()).filter(
    (entry) =>
      channelIds.has(entry.channelId) && (userId === null || entry.userId === userId),
  );
  return { channelIds: [...channelIds], entries };
}

/** Local-only room clear for webhook events; LiveKit already closed the room. */
export function clearChannelRoomLocal(channelId) {
  const users = voiceRooms.get(channelId);
  if (!users) return [];
  const left = [...users.keys()].map((userId) => ({ channelId, userId }));
  voiceRooms.delete(channelId);
  return left;
}

/** Local-only seat removal for webhook events; LiveKit already removed the user. */
export function leaveRoomLocal(channelId, userId) {
  const room = voiceRooms.get(channelId);
  if (!room) return false;
  const had = room.has(userId);
  room.delete(userId);
  if (room.size === 0) voiceRooms.delete(channelId);
  return had;
}

/** Removes one local seat only when it joined at or before cutoff; zero removes it regardless. */
export function leaveRoomLocalBefore(channelId, userId, cutoff) {
  const room = voiceRooms.get(channelId);
  const seat = room?.get(userId);
  if (!seat) return false;
  if (cutoff > 0 && Number(seat.joinedAt) > cutoff) return false;
  return leaveRoomLocal(channelId, userId);
}

/** Clears local voice rooms by channel id. */
export function clearVoiceChannels(channelIds) {
  for (const channelId of channelIds) {
    voiceRooms.delete(channelId);
    void deleteSfuRoom(channelId);
  }
}

/** Empties one local voice room and returns the seats that were removed. */
export function leaveChannelRooms(channelId) {
  const users = voiceRooms.get(channelId);
  if (!users) return [];
  const left = [...users.keys()].map((userId) => ({ channelId, userId }));
  voiceRooms.delete(channelId);
  void deleteSfuRoom(channelId);
  return left;
}

export function leaveAllRooms(userId) {
  const left = [];
  for (const [channelId, users] of voiceRooms) {
    if (users.delete(userId)) {
      left.push(channelId);
      if (users.size === 0) voiceRooms.delete(channelId);
      void removeSfuParticipant(channelId, userId);
    }
  }
  return left;
}

export function joinRoom(channelId, userId, state = {}) {
  let room = voiceRooms.get(channelId);
  if (!room) {
    room = new Map();
    voiceRooms.set(channelId, room);
  }
  room.set(userId, {
    muted: Boolean(state.muted),
    deafened: Boolean(state.deafened),
    joinedAt: Date.now(),
    stageRole: state.stageRole === 'speaker' || state.stageRole === 'listener' ? state.stageRole : null,
    handRaised: Boolean(state.handRaised),
    handRaisedAt: state.handRaisedAt === null || state.handRaisedAt === undefined ? null : Number(state.handRaisedAt),
  });
  return room;
}

export function updateRoomState(channelId, userId, patch) {
  const room = voiceRooms.get(channelId);
  if (!room) return;
  const current = room.get(userId);
  if (!current) return;
  room.set(userId, { ...current, ...patch });
}

export function leaveRoom(channelId, userId) {
  const room = voiceRooms.get(channelId);
  if (!room) return;
  const had = room.has(userId);
  room.delete(userId);
  if (room.size === 0) voiceRooms.delete(channelId);
  if (had) void removeSfuParticipant(channelId, userId);
}

const userGuildCache = new Map();
const guildMemberCache = new Map();
// Other regions clear these through /internal/forget. The short lifetime is a
// second guard so a missed peer message cannot keep an old member list for
// ever.
const MEMBERSHIP_CACHE_MS = 30_000;

export async function guildIdsForUser(userId) {
  const cached = userGuildCache.get(userId);
  if (cached && Date.now() - cached.at < MEMBERSHIP_CACHE_MS) return cached.ids;
  const rows = await all('SELECT guild_id FROM guild_members WHERE user_id = $1', [userId]);
  const ids = rows.map((r) => r.guild_id);
  userGuildCache.set(userId, { at: Date.now(), ids });
  return ids;
}

export function invalidateGuildCache(userId) {
  if (userId) {
    userGuildCache.delete(userId);
    guildMemberCache.clear();
  } else {
    userGuildCache.clear();
    guildMemberCache.clear();
  }
}

export async function guildMemberIds(guildId) {
  const cached = guildMemberCache.get(guildId);
  if (cached && Date.now() - cached.at < MEMBERSHIP_CACHE_MS) return cached.ids;
  const rows = await all('SELECT user_id FROM guild_members WHERE guild_id = $1', [guildId]);
  const ids = rows.map((r) => r.user_id);
  guildMemberCache.set(guildId, { at: Date.now(), ids });
  return ids;
}

export async function guildIdForChannel(channelId) {
  const row = await one('SELECT guild_id FROM channels WHERE id = $1', [channelId]);
  return row ? row.guild_id : null;
}

export async function channelExists(channelId) {
  return Boolean(await one('SELECT 1 AS ok FROM channels WHERE id = $1', [channelId]));
}

export { MAX_PARTICIPANTS, MAX_STAGE_PARTICIPANTS, MAX_STAGE_SPEAKERS };
