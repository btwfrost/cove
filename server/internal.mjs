// Routes for the other machines of this app, never for a browser.
//
// They are reachable only with the shared secret, only when the bus is on, and
// only from the private network: Fly adds `fly-client-ip` to anything that came
// in from the internet, so a request through the proxy is refused even if the
// secret leaks. Without the secret the routes answer 404, like a path that does
// not exist.
import { BUS_ON, MACHINE_ID, busSecretMatches } from './bus.mjs';
import { closeSessionSockets, closeUserSockets, deliverLocal, localOnlineIds } from './hub.mjs';
import {
  guildMemberIds,
  invalidateGuildCache,
  leaveGuildRooms,
  leaveGuildRoomsAll,
  roomSnapshot,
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
    if (!firstTime(req.body?.eventId)) return res.status(204).end();
    // Deliver only. A forwarded event must never be forwarded again.
    deliverLocal(clean, payload);
    return res.status(204).end();
  });

  router.get('/internal/online', (_req, res) => {
    res.json({ userIds: localOnlineIds() });
  });

  // Voice members of this machine, so a call is one room across regions.
  router.get('/internal/voice', (_req, res) => {
    res.json({ members: roomSnapshot() });
  });

  // A real answer from this machine, with the place it runs in.
  router.get('/internal/health', (_req, res) => {
    res.json({ ok: true, region: ownRegion(), uptimeSeconds: Math.round(process.uptime()) });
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
    if (!guildId || guildId.length > 64 || (userId && userId.length > 64)) {
      return res.status(400).json({ error: 'bad voice eviction' });
    }
    const left = userId
      ? (await leaveGuildRooms(userId, guildId)).map((channelId) => ({ channelId, userId }))
      : await leaveGuildRoomsAll(guildId);
    if (left.length) {
      const members = await guildMemberIds(guildId);
      for (const entry of left) {
        deliverLocal(members, {
          type: 'voice:leave',
          channelId: entry.channelId,
          userId: entry.userId,
        });
      }
    }
    if (userId) deliverLocal([userId], { type: 'guild:removed', guildId });
    invalidateGuildCache(userId || undefined);
    return res.json({ left: left.length });
  });

  return router;
}
