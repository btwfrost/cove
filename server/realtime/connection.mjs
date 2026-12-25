// WebSocket connection handshake, ready snapshots and socket cleanup.

import { all, run } from '../db.mjs';
import {
  addSocket,
  audienceOf,
  getPresence,
  hasSockets,
  onlineSnapshot,
  presenceSnapshot,
  removeSocket,
  sendToPeers,
  setPresence,
} from '../hub.mjs';
import { viewableChannelIds } from '../perms.mjs';
import {
  guildIdsForUser,
  leaveAllRooms,
  roomMembersAll,
  roomSnapshot,
  roomSnapshotAll,
  voiceRooms,
} from '../rooms.mjs';
import { dmForUser } from '../dm.mjs';
import { cancelRingOnLeave } from './callRing.mjs';
import { forgetRemoteVoice } from '../bus.mjs';
import { take } from '../rate.mjs';
import { sendBotReady } from '../botGateway.mjs';
import { announce, endCallIfEmpty, syncCallActive } from './roomAccess.mjs';
import { authenticateSocket, clientIp } from './requestAuth.mjs';
import { canOpenSocket, registerSocket, unregisterSocket } from './state.mjs';
import { createSocketHandler } from './socketHandlers.mjs';

export async function handleConnection(ws, request) {
  // Hold frames from the first millisecond. The lookups below take a few
  // awaits, and a frame with no listener is dropped by the socket library.
  const earlyFrames = [];
  let earlyClosed = false;
  const holdEarly = (raw) => {
    // A client that talks before it is authorised cannot queue an unlimited
    // amount of work. Eight small frames is plenty for a real browser.
    if (earlyFrames.length >= 8) {
      if (!earlyClosed) {
        earlyClosed = true;
        ws.close(1008, 'Too much before ready');
      }
      return;
    }
    earlyFrames.push(raw);
  };
  ws.on('message', holdEarly);

  // A browser always sends Origin on a WebSocket handshake. Refuse sockets
  // that another site opened, so a hostile page cannot ride the session cookie.
  const origin = request.headers.origin;
  if (origin) {
    let allowed = false;
    try {
      const parsed = new URL(origin);
      const site = (process.env.SITE_ORIGIN || '').replace(/\/$/, '');
      allowed = parsed.host === request.headers.host || (site !== '' && origin === site);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      ws.close(4403, 'origin not allowed');
      return;
    }
  }

  // A cheap per-IP handshake budget runs before any database lookup, so
  // random cookies and tokens cannot turn a socket flood into a DB flood.
  const ip = clientIp(request) || request.socket?.remoteAddress || 'unknown';
  if (!take(`ws-handshake:${ip}`, 240, 60_000)) {
    ws.close(1013, 'Too many attempts');
    return;
  }

  const auth = await authenticateSocket(request);
  if (!auth.ok) {
    ws.close(auth.code, auth.reason);
    return;
  }
  const { user, isBot, token, botTokenHash } = auth;

  const userId = user.id;
  ws.coveUserId = userId;
  ws.coveIsBot = isBot;
  ws.coveBotTokenHash = isBot ? botTokenHash : null;

  if (!canOpenSocket(userId, ip)) {
    ws.close(1013, 'Too many connections');
    return;
  }

  registerSocket(userId, ip);
  ws.on('close', () => {
    unregisterSocket(userId, ip);
  });

  const first = !hasSockets(userId);
  addSocket(userId, ws, token);
  // A bot is online while its socket is open, even though its saved status
  // stays offline so it does not look like a person who forgot to leave.
  if (first) setPresence(userId, isBot ? 'online' : user.status);

  const peers = await audienceOf(userId);
  // Ask the other machines straight away, but do not hold the first frame
  // for their answer. A slow region must not make a new socket wait.
  const regions = Promise.all([onlineSnapshot(peers), roomSnapshotAll()]).catch(() => null);

  const visibleChannels = new Set();
  for (const guildId of await guildIdsForUser(userId)) {
    const rows = await all(
      "SELECT id FROM channels WHERE guild_id = $1 AND type IN ('voice', 'stage')",
      [guildId],
    );
    const seen = await viewableChannelIds(
      rows.map((row) => row.id),
      guildId,
      userId,
    );
    for (const id of seen) visibleChannels.add(id);
  }

  // Local state goes out first, with no network calls in front of it.
  ws.send(
    JSON.stringify({
      type: 'ready',
      // The browser needs the server clock to label a kept answer as
      // "last seen" without trusting its own clock.
      now: Date.now(),
      presences: presenceSnapshot(peers),
      voice: roomSnapshot().filter((entry) => visibleChannels.has(entry.channelId)),
    }),
  );
  if (isBot) void sendBotReady(ws, user).catch(() => undefined);

  // Then the same view with the other regions' people and voice seats added.
  void regions.then((answer) => {
    if (!answer || ws.readyState !== ws.OPEN) return;
    const [online, voice] = answer;
    ws.send(
      JSON.stringify({
        type: 'ready:regions',
        now: Date.now(),
        presences: online,
        voice: voice.filter((entry) => visibleChannels.has(entry.channelId)),
      }),
    );
  });

  if (first) {
    await sendToPeers(userId, { type: 'presence', userId, status: getPresence(userId), at: Date.now() });
  }

  const onMessage = createSocketHandler({ ws, user, userId, isBot });
  ws.off('message', holdEarly);
  ws.on('message', onMessage);
  for (const raw of earlyFrames) onMessage(raw);

  ws.on('close', () => {
    void (async () => {
      const last = removeSocket(userId, ws);
      if (!last) return;
      // A caller who closes the app is hanging up. Capture the room seats
      // before the sockets leave, so an unanswered call records a missed call.
      const dmRooms = [];
      for (const roomId of voiceRooms.keys()) {
        if (!roomId.startsWith('dm:') || !voiceRooms.get(roomId)?.has(userId)) continue;
        const present = await roomMembersAll(roomId).catch(() => []);
        const dm = await dmForUser(roomId.slice(3), userId).catch(() => null);
        dmRooms.push({ roomId, present, dm });
      }
      // Cancel the ring while the caller's seat is still present, so the
      // fallback window can read its joined time even when the timer runs elsewhere.
      for (const room of dmRooms) {
        if (!room.dm) continue;
        await cancelRingOnLeave({
          roomId: room.roomId,
          dm: room.dm,
          user,
          present: room.present,
        }).catch(() => undefined);
      }
      const left = leaveAllRooms(userId);
      if (left.length > 0) forgetRemoteVoice();
      for (const roomId of left) {
        await announce(roomId, { type: 'voice:leave', channelId: roomId, userId });
        // A closed socket can be a short network drop. Keep a direct call open
        // while the other person is still seated so the client can rejoin.
        await endCallIfEmpty(roomId, { leftOnPurpose: false });
        await syncCallActive(roomId);
      }
      const leftAt = Date.now();
      await run('UPDATE users SET last_seen = $1 WHERE id = $2', [leftAt, userId]);
      // A bot stays online in the member list even when its socket closes:
      // an owner expects it to be there, and it acts through the API anyway.
      if (!isBot) {
        setPresence(userId, 'offline');
        await sendToPeers(userId, {
          type: 'presence',
          userId,
          status: 'offline',
          at: leftAt,
        });
      }
    })().catch((error) => console.error('[ws] close', error.message));
  });

  ws.on('error', () => {
    /* socket errors are handled by close */
  });
}
