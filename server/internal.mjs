// Routes for the other machines of this app, never for a browser.
//
// They are reachable only with the shared secret, only when the bus is on, and
// only from the private network: Fly adds `fly-client-ip` to anything that came
// in from the internet, so a request through the proxy is refused even if the
// secret leaks. Without the secret the routes answer 404, like a path that does
// not exist.
import {
  BUS_ON,
  MACHINE_ID,
  busSecretMatches,
  forgetRemoteVoice,
  noteDuplicateEvent,
  noteVoiceEvictions,
} from './bus.mjs';
import { closeSessionSockets, closeUserSockets, deliverLocal, localOnlineIds } from './hub.mjs';
import {
  invalidateGuildCache,
  leaveChannelRooms,
  leaveGuildRooms,
  leaveGuildRoomsAll,
  leaveRoom,
  roomMembers,
  roomSnapshot,
  updateRoomState,
  voiceRooms,
} from './rooms.mjs';
import { ownRegion } from './regions.mjs';
import { forgetLocalPermissions } from './perms.mjs';

/** Event ids already delivered, so a bounced copy is dropped, not shown twice. */
const seen = new Map();
// The bus retries for ten minutes; at the busiest allowed rate that is about
// 9,600 events. Keep enough ids that a late copy is still recognised.
const SEEN_MAX = 20_000;

function firstTime(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return true;
  if (seen.has(id)) return false;
  seen.set(id, Date.now());
  if (seen.size > SEEN_MAX) {
    const oldest = seen.keys().next().value;
    seen.delete(oldest);
  }
  return true;
}

/** @param {import('express').Express} express */
export function createBusRouter(express) {
  const router = express.Router();

  router.use('/internal', (req, res, next) => {
    if (!BUS_ON) return res.status(404).end();
    if (req.headers['fly-client-ip']) return res.status(404).end();
    if (!busSecretMatches(req.headers['x-cove-bus'])) return res.status(404).end();
    return next();
  });

  router.post('/internal/bus', (req, res) => {
    const ids = req.body?.userIds;
    const payload = req.body?.payload;
    if (!Array.isArray(ids) || !payload || typeof payload !== 'object') {
      return res.status(400).json({ error: 'bad event' });
    }
    const clean = ids.filter((id) => typeof id === 'string').slice(0, 5_000);
    // A retry can carry the same event twice. Deliver each event id once.
    // A peer name can also resolve to this machine, or a retry can carry the
    // same event again. The sender already delivered to its own sockets, so a
    // post from this machine is dropped rather than shown twice.
    if (req.body?.from === MACHINE_ID) return res.status(204).end();
    if (!firstTime(req.body?.eventId)) {
      noteDuplicateEvent();
      return res.status(204).end();
    }
    // Deliver only. A forwarded event must never be forwarded again.
    deliverLocal(clean, payload);
    return res.status(204).end();
  });

  router.get('/internal/online', (_req, res) => {
    res.json({ userIds: localOnlineIds() });
  });

  // Voice members of this machine, so a call is one room across regions.
  router.get('/internal/voice', (_req, res) => {
    res.json({ members: roomSnapshot(true) });
  });

  // Totals per machine for the drift check. The route is private and the
  // response contains no addresses or identities beyond the local snapshot.
  router.get('/internal/voice-health', (_req, res) => {
    res.json({ machineId: MACHINE_ID, members: roomSnapshot(), onlineIds: localOnlineIds() });
  });

  // A real answer from this machine, with the place it runs in.
  router.get('/internal/health', (_req, res) => {
    res.json({
      ok: true,
      region: ownRegion(),
      machineId: MACHINE_ID,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  router.post('/internal/forget', (_req, res) => {
    forgetLocalPermissions();
    invalidateGuildCache();
    return res.status(204).end();
  });

  // A password recovery closes the account's sockets on every machine. The
  // request is private, secret-checked and has no public proxy path.
  router.post('/internal/revoke-user', (req, res) => {
    const userId = String(req.body?.userId ?? '');
    const keepToken = String(req.body?.keepToken ?? '').slice(0, 200);
    if (!userId || userId.length > 64) return res.status(400).json({ error: 'bad user' });
    return res.json({ closed: closeUserSockets(userId, 'session revoked', { keepToken }) });
  });

  // Signing out one session closes that session's sockets on every machine.
  router.post('/internal/revoke-session', (req, res) => {
    const token = String(req.body?.token ?? '');
    if (!token || token.length > 200) return res.status(400).json({ error: 'bad session' });
    return res.json({ closed: closeSessionSockets(token, 'signed out') });
  });

  // A leave or server delete handled by one region also clears local voice
  // seats on the other regions, so a modified client cannot stay connected.
  router.post('/internal/evict-voice', async (req, res) => {
    const guildId = String(req.body?.guildId ?? '');
    const userId = req.body?.userId ? String(req.body.userId) : null;
    const channelId = req.body?.channelId ? String(req.body.channelId) : null;
    const rawChannelIds = req.body?.channelIds;
    const hasChannelIds = rawChannelIds !== undefined;
    if (hasChannelIds && !Array.isArray(rawChannelIds)) {
      return res.status(400).json({ error: 'bad voice eviction' });
    }
    const channelIds = hasChannelIds
      ? rawChannelIds
          .filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)
          .slice(0, 1_000)
      : [];
    if (
      !guildId ||
      guildId.length > 64 ||
      (userId && userId.length > 64) ||
      (channelId && channelId.length > 64)
    ) {
      return res.status(400).json({ error: 'bad voice eviction' });
    }
    // The machine that started the action already told clients about the
    // leaves. This side only clears its own room state, so clients do not get
    // the same voice:leave twice. An explicit empty channelIds list is a
    // no-op, not a request to clear every room in the guild.
    let left = 0;
    if (hasChannelIds) {
      for (const id of channelIds) left += leaveChannelRooms(id).length;
    } else if (channelId && userId) {
      if (roomMembers(channelId).includes(userId)) {
        leaveRoom(channelId, userId);
        left = 1;
      }
    } else if (channelId) {
      left = leaveChannelRooms(channelId).length;
    } else if (userId) {
      left = (await leaveGuildRooms(userId, guildId)).length;
    } else {
      left = (await leaveGuildRoomsAll(guildId)).length;
    }
    noteVoiceEvictions(left);
    if (left > 0) forgetRemoteVoice();
    invalidateGuildCache(userId || undefined);
    return res.json({ left });
  });

  // A DM or group can disappear before a peer sees the eviction. Use the
  // room id captured by the caller and clear only the named local seats.
  router.post('/internal/evict-dm-voice', (req, res) => {
    const roomId = String(req.body?.roomId ?? '');
    const userIds = req.body?.userIds;
    if (
      !/^dm:[a-zA-Z0-9-]{1,64}$/.test(roomId) ||
      !Array.isArray(userIds) ||
      userIds.length > 10 ||
      userIds.some((id) => typeof id !== 'string' || !id || id.length > 64)
    ) return res.status(400).json({ error: 'bad voice eviction' });
    let left = 0;
    for (const userId of new Set(userIds)) {
      if (!roomMembers(roomId).includes(userId)) continue;
      leaveRoom(roomId, userId);
      left += 1;
    }
    noteVoiceEvictions(left);
    if (left > 0) forgetRemoteVoice();
    return res.json({ left });
  });

  // A stage moderator on another machine moves a seat here: invite a listener
  // to speak, send a speaker back to the audience, or raise/lower a hand.
  router.post('/internal/voice-stage', (req, res) => {
    const channelId = String(req.body?.channelId ?? '');
    const userId = String(req.body?.userId ?? '');
    const patch = req.body?.patch;
    if (
      !channelId ||
      channelId.length > 200 ||
      !userId ||
      userId.length > 64 ||
      !patch ||
      typeof patch !== 'object'
    ) {
      return res.status(400).json({ error: 'bad voice stage update' });
    }
    const next = {};
    if (patch.stageRole === 'speaker' || patch.stageRole === 'listener') {
      next.stageRole = patch.stageRole;
    }
    if (typeof patch.handRaised === 'boolean') next.handRaised = patch.handRaised;
    if (typeof patch.muted === 'boolean') next.muted = patch.muted;
    const seat = voiceRooms.get(channelId)?.get(userId);
    if (!seat) return res.json({ ok: false });
    // The seat rules hold on this machine too: a listener is always muted and
    // a speaker never keeps a raised hand.
    if (next.stageRole === 'listener') {
      next.muted = true;
      next.handRaised = false;
    } else if (next.stageRole === 'speaker') {
      next.handRaised = false;
    }
    if (next.muted === false && (next.stageRole ?? seat.stageRole) === 'listener') {
      next.muted = true;
    }
    updateRoomState(channelId, userId, next);
    forgetRemoteVoice();
    return res.json({ ok: true });
  });

  // Clear named local seats after a role or permission change, or after an
  // account joins a new room on another machine. maxJoinedAt stops a delayed
  // cleanup from removing a newer seat in the same room.
  router.post('/internal/evict-voice-seats', (req, res) => {
    const seats = req.body?.seats;
    if (
      !Array.isArray(seats) ||
      seats.length === 0 ||
      seats.length > 500 ||
      seats.some((item) =>
        !item ||
        typeof item.roomId !== 'string' ||
        !item.roomId ||
        item.roomId.length > 200 ||
        typeof item.userId !== 'string' ||
        !item.userId ||
        item.userId.length > 64 ||
        (item.maxJoinedAt !== undefined &&
          (typeof item.maxJoinedAt !== 'number' || !Number.isFinite(item.maxJoinedAt))))
    ) {
      return res.status(400).json({ error: 'bad voice eviction' });
    }
    let left = 0;
    const removed = new Set();
    for (const item of seats) {
      const seat = voiceRooms.get(item.roomId)?.get(item.userId);
      if (!seat) continue;
      const max = Number(item.maxJoinedAt ?? 0);
      if (max > 0 && Number(seat.joinedAt) > max) continue;
      leaveRoom(item.roomId, item.userId);
      removed.add(item.roomId);
      left += 1;
    }
    noteVoiceEvictions(left);
    if (left > 0) forgetRemoteVoice();
    return res.json({ left, removed: [...removed] });
  });

  return router;
}
