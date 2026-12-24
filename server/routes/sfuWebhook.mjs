// LiveKit SFU webhook. LiveKit signs the raw body with a JWT in Authorization;
// only a verified event reaches the voice cleanup below. This route must be
// mounted before the browser cross-site guard and JSON reader, like Stripe.
import { sfuConfig, verifySfuWebhook } from '../sfu.mjs';
import { forgetRemoteVoice, noteVoiceEvictions, postEveryPeer } from '../bus.mjs';
import { sendToUser } from '../hub.mjs';
import {
  guildIdForChannel,
  leaveChannelRooms,
  leaveRoom,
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

async function announceLeave(channelId, guildId, userId) {
  const payload = { type: 'voice:leave', channelId, userId };
  if (guildId) {
    await announce(channelId, payload).catch(() => undefined);
  } else {
    sendToUser(userId, payload);
  }
}

async function evictPeers(guildId, body) {
  if (!guildId) return;
  await postEveryPeer('/internal/evict-voice', { guildId, ...body }).catch(() => undefined);
}

async function participantLeft(event, channelId) {
  const userId = String(event.participant?.identity ?? '');
  if (!userId) return;
  const guildId = await channelGuild(channelId);
  const hadSeat = roomMembers(channelId).includes(userId);
  if (hadSeat) leaveRoom(channelId, userId);
  forgetRemoteVoice();
  if (hadSeat) noteVoiceEvictions(1);
  await announceLeave(channelId, guildId, userId);
  await evictPeers(guildId, { userId, channelId });
}

async function roomFinished(channelId) {
  const guildId = await channelGuild(channelId);
  const users = new Set();
  for (const entry of await roomSnapshotAll().catch(() => [])) {
    if (entry.channelId === channelId) users.add(entry.userId);
  }
  const local = leaveChannelRooms(channelId);
  for (const entry of local) users.add(entry.userId);
  forgetRemoteVoice();
  if (local.length) noteVoiceEvictions(local.length);
  for (const userId of users) {
    await announceLeave(channelId, guildId, userId);
  }
  await evictPeers(guildId, { channelIds: [channelId] });
  return local.length;
}

async function handleEvent(event) {
  const roomName = String(event?.room?.name ?? '');
  if (!roomName.startsWith('channel:')) return;
  const channelId = roomName.slice('channel:'.length);
  if (!channelId) return;
  if (event.event === 'participant_left') {
    await participantLeft(event, channelId);
  } else if (event.event === 'room_finished') {
    await roomFinished(channelId);
  }
}

/** Express handler for POST /api/sfu/webhook with the raw body Buffer. */
export async function sfuWebhook(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const config = sfuConfig();
  if (!config.enabled) {
    res.status(503).json({ error: 'SFU voice is not configured on this server.' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (raw.length > 1024 * 1024) {
    res.status(413).json({ error: 'That request is too large.' });
    return;
  }
  const claims = verifySfuWebhook(raw, req.headers.authorization, config);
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
