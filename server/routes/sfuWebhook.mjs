// LiveKit SFU webhook. LiveKit signs the raw body with a JWT in Authorization;
// only a verified event reaches the voice cleanup below. This route must be
// mounted before the browser cross-site guard and JSON reader, like Stripe.
import { sfuConfigs, verifySfuWebhook } from '../sfu.mjs';
import { forgetRemoteVoice, noteVoiceEvictions, postEveryPeer } from '../bus.mjs';
import { sendToUser } from '../hub.mjs';
import {
  clearChannelRoomLocal,
  guildIdForChannel,
  leaveRoomLocal,
  roomMembers,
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
  const guildId = room.kind === 'channel' ? await channelGuild(room.channelId) : null;
  const hadSeat = roomMembers(room.roomId).includes(userId);
  if (hadSeat) leaveRoomLocal(room.roomId, userId);
  forgetRemoteVoice();
  if (hadSeat) noteVoiceEvictions(1);
  await announceLeave(room.roomId, userId);
  if (room.kind === 'channel') {
    await evictPeers(guildId, { userId, channelId: room.channelId });
  } else {
    await evictPeerSeats([{ roomId: room.roomId, userId }]);
  }
}

async function roomFinished(room) {
  const guildId = room.kind === 'channel' ? await channelGuild(room.channelId) : null;
  const users = new Set();
  for (const entry of await roomSnapshotAll().catch(() => [])) {
    if (entry.channelId === room.roomId) users.add(entry.userId);
  }
  const local = clearChannelRoomLocal(room.roomId);
  for (const entry of local) users.add(entry.userId);
  forgetRemoteVoice();
  if (local.length) noteVoiceEvictions(local.length);
  for (const userId of users) {
    await announceLeave(room.roomId, userId);
  }
  if (room.kind === 'channel') {
    await evictPeers(guildId, { channelIds: [room.channelId] });
  } else {
    await evictPeerSeats([...users].map((userId) => ({ roomId: room.roomId, userId })));
  }
  return local.length;
}

async function handleEvent(event) {
  const roomName = String(event?.room?.name ?? '');
  const room = parseRoom(roomName);
  if (!room) return;
  if (event.event === 'participant_left') {
    await participantLeft(event, room);
  } else if (event.event === 'room_finished') {
    await roomFinished(room);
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
