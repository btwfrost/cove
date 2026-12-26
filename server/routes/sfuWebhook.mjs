// LiveKit SFU webhook. LiveKit signs the raw body with a JWT in Authorization;
// only a verified event reaches the voice cleanup below. This route must be
// mounted before the browser cross-site guard and JSON reader, like Stripe.
import { sfuConfigs, verifySfuWebhook } from '../sfu.mjs';
import {
  forgetRemoteVoice,
  noteVoiceEvictions,
  postEveryPeer,
  remoteVoiceMembers,
} from '../bus.mjs';
import { sendToUser } from '../hub.mjs';
import {
  guildIdForChannel,
  leaveRoomLocal,
  leaveRoomLocalBefore,
  roomMembers,
  roomSnapshot,
  roomSnapshotAll,
} from '../rooms.mjs';
import { announce } from '../realtime/roomAccess.mjs';

const MAX_SEEN_EVENTS = 2_000;
const SEEN_RETENTION_MS = 10 * 60_000;
const seenEvents = new Map();

function seenBefore(id, now = Date.now()) {
  if (!id) return false;
  if (seenEvents.size >= MAX_SEEN_EVENTS) {
    for (const [key, at] of seenEvents) {
      if (now - at > SEEN_RETENTION_MS || seenEvents.size >= MAX_SEEN_EVENTS) {
        seenEvents.delete(key);
      }
      if (seenEvents.size < MAX_SEEN_EVENTS) break;
    }
  }
  return seenEvents.has(id);
}

function rememberEvent(id, now = Date.now()) {
  if (!id) return;
  seenEvents.set(id, now);
}

async function channelGuild(channelId) {
  try {
    return (await guildIdForChannel(channelId)) || null;
  } catch {
    return null;
  }
}

/** Reads a LiveKit room name: `channel:<id>`, `dm:<id>` or `hangout:<id>`. */
function parseRoom(roomName) {
  if (roomName.startsWith('channel:') && roomName.length > 8) {
    const channelId = roomName.slice(8);
    return { roomId: channelId, channelId, kind: 'channel' };
  }
  if (/^dm:[a-zA-Z0-9-]{1,64}$/.test(roomName)) {
    return { roomId: roomName, dmId: roomName.slice(3), kind: 'dm' };
  }
  if (/^hangout:[a-zA-Z0-9-]{1,64}$/.test(roomName)) {
    return { roomId: roomName, hangoutId: roomName.slice(8), kind: 'hangout' };
  }
  return null;
}

async function announceLeave(roomId, userId) {
  const payload = { type: 'voice:leave', channelId: roomId, userId };
  await announce(roomId, payload).catch(() => {
    sendToUser(userId, payload);
  });
}

function timestampMs(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/** Whole seconds cover any millisecond inside that second. */
function secondsCutoff(seconds) {
  return seconds > 0 ? seconds * 1000 + 999 : 0;
}

/** LiveKit send time the participant joined, in ms. Zero means unknown. */
function participantLeftCutoff(event) {
  const participant = event?.participant;
  const millis = timestampMs(participant?.joinedAtMs);
  return millis > 0 ? millis : secondsCutoff(timestampMs(participant?.joinedAt));
}

/** When LiveKit sent the webhook event (the room finish time), in ms. */
function eventCreatedCutoff(event) {
  const millis = timestampMs(event?.createdAtMs);
  if (millis > 0) return millis;
  return secondsCutoff(timestampMs(event?.createdAt));
}

/** Fallback when a finished event has no send time: the room creation time. */
function roomCreatedCutoff(event) {
  const room = event?.room;
  const millis = timestampMs(room?.creationTimeMs);
  return millis > 0 ? millis : secondsCutoff(timestampMs(room?.creationTime));
}

function roomFinishedCutoff(event) {
  return eventCreatedCutoff(event) || roomCreatedCutoff(event);
}

async function seatJoinedAt(roomId, userId) {
  let latest = 0;
  for (const entry of roomSnapshot(true)) {
    if (entry.channelId === roomId && entry.userId === userId) {
      latest = Math.max(latest, timestampMs(entry.joinedAt));
    }
  }
  for (const entry of await remoteVoiceMembers().catch(() => [])) {
    if (entry.channelId === roomId && entry.userId === userId) {
      latest = Math.max(latest, timestampMs(entry.joinedAt));
    }
  }
  return latest;
}

async function evictPeers(guildId, body) {
  if (!guildId) return;
  await postEveryPeer('/internal/evict-voice', { guildId, ...body }).catch(() => undefined);
}

async function evictPeerSeats(seats) {
  if (!seats.length) return;
  await postEveryPeer('/internal/evict-voice-seats', { seats }).catch(() => undefined);
}

async function participantLeft(event, room) {
  const userId = String(event.participant?.identity ?? '');
  if (!userId) return;
  const cutoff = participantLeftCutoff(event);
  if (cutoff > 0) {
    const joinedAt = await seatJoinedAt(room.roomId, userId);
    if (joinedAt > cutoff) {
      // The user is in a newer session for this room. Clear only older copies
      // here and on other machines and do not tell clients to leave.
      const removedLocal = leaveRoomLocalBefore(room.roomId, userId, cutoff);
      forgetRemoteVoice();
      if (removedLocal) noteVoiceEvictions(1);
      await evictPeerSeats([{ roomId: room.roomId, userId, maxJoinedAt: cutoff }]);
      return;
    }
  }
  const guildId = room.kind === 'channel' ? await channelGuild(room.channelId) : null;
  const hadSeat = roomMembers(room.roomId).includes(userId);
  if (hadSeat) leaveRoomLocal(room.roomId, userId);
  forgetRemoteVoice();
  if (hadSeat) noteVoiceEvictions(1);
  await announceLeave(room.roomId, userId);
  if (room.kind === 'channel') {
    await evictPeers(guildId, { userId, channelId: room.channelId });
  } else {
    await evictPeerSeats([
      { roomId: room.roomId, userId, ...(cutoff > 0 ? { maxJoinedAt: cutoff } : {}) },
    ]);
  }
}

async function roomFinished(event, room) {
  const cutoff = roomFinishedCutoff(event);
  const guildId = room.kind === 'channel' ? await channelGuild(room.channelId) : null;
  const users = new Set();
  let localCount = 0;
  for (const entry of roomSnapshot(true)) {
    if (entry.channelId !== room.roomId) continue;
    const joinedAt = timestampMs(entry.joinedAt);
    if (cutoff > 0 && joinedAt > cutoff) continue;
    if (leaveRoomLocal(room.roomId, entry.userId)) {
      users.add(entry.userId);
      localCount += 1;
    }
  }
  for (const entry of await roomSnapshotAll(true).catch(() => [])) {
    if (entry.channelId !== room.roomId) continue;
    const joinedAt = timestampMs(entry.joinedAt);
    if (cutoff > 0 && joinedAt > cutoff) continue;
    users.add(entry.userId);
  }
  forgetRemoteVoice();
  if (localCount) noteVoiceEvictions(localCount);
  for (const userId of users) {
    await announceLeave(room.roomId, userId);
  }
  if (!users.size) return 0;
  if (cutoff > 0) {
    await evictPeerSeats(
      [...users].map((userId) => ({ roomId: room.roomId, userId, maxJoinedAt: cutoff })),
    );
  } else if (room.kind === 'channel') {
    await evictPeers(guildId, { channelIds: [room.channelId] });
  } else {
    await evictPeerSeats([...users].map((userId) => ({ roomId: room.roomId, userId })));
  }
  return localCount;
}

async function handleEvent(event) {
  const roomName = String(event?.room?.name ?? '');
  const room = parseRoom(roomName);
  if (!room) return;
  if (event.event === 'participant_left') {
    await participantLeft(event, room);
  } else if (event.event === 'room_finished') {
    await roomFinished(event, room);
  }
}

/** Express handler for POST /api/sfu/webhook with the raw body Buffer. */
export async function sfuWebhook(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const configs = sfuConfigs();
  if (!configs.length) {
    res.status(503).json({ error: 'SFU voice is not configured on this server.' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (raw.length > 1024 * 1024) {
    res.status(413).json({ error: 'That request is too large.' });
    return;
  }
  const claims = configs
    .map((config) => verifySfuWebhook(raw, req.headers.authorization, config))
    .find(Boolean);
  if (!claims) {
    res.status(401).json({ error: 'Bad SFU webhook signature.' });
    return;
  }
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'Bad SFU webhook event.' });
    return;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.event !== 'string') {
    res.status(400).json({ error: 'Bad SFU webhook event.' });
    return;
  }
  const id = typeof event.id === 'string' && event.id ? event.id : null;
  if (seenBefore(id)) {
    res.json({ ok: true });
    return;
  }
  try {
    await handleEvent(event);
    rememberEvent(id);
    res.json({ ok: true });
  } catch (error) {
    console.error('[sfu] webhook failed', error?.message ?? error);
    res.status(500).json({ error: 'Webhook failed.' });
  }
}

/** Test seam: clear the short replay cache. */
export function resetSfuWebhookSeen() {
  seenEvents.clear();
}
