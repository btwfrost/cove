import { WebSocketServer } from 'ws';
import { all, run } from './db.mjs';
import { readToken, userByToken } from './auth.mjs';
import {
  addSocket,
  broadcastGuild,
  getPresence,
  hasSockets,
  removeSocket,
  sendToPeers,
  sendToUser,
  setPresence,
} from './hub.mjs';
import {
  MAX_PARTICIPANTS,
  channelExists,
  guildIdForChannel,
  guildIdsForUser,
  guildMemberIds,
  joinRoom,
  leaveAllRooms,
  leaveRoom,
  roomMembers,
  roomSnapshot,
  updateRoomState,
} from './rooms.mjs';

function cookieToken(request) {
  const raw = request.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === 'cove_session') {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

async function peersOf(userId) {
  const ids = new Set();
  for (const guildId of await guildIdsForUser(userId)) {
    for (const memberId of await guildMemberIds(guildId)) ids.add(memberId);
  }
  ids.delete(userId);
  return [...ids];
}

export function attachRealtime(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', async (ws, request) => {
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

    const token = cookieToken(request) ?? readToken(request);
    const user = await userByToken(token).catch(() => null);
    if (!user) {
      ws.close(4401, 'signed out');
      return;
    }

    const userId = user.id;
    const first = !hasSockets(userId);
    addSocket(userId, ws);
    if (first) setPresence(userId, user.status);

    const peers = await peersOf(userId);
    const online = peers
      .filter((id) => getPresence(id) !== 'offline')
      .map((id) => ({ userId: id, status: getPresence(id) }));

    const visibleChannels = new Set();
    for (const guildId of await guildIdsForUser(userId)) {
      const rows = await all("SELECT id FROM channels WHERE guild_id = $1 AND type = 'voice'", [
        guildId,
      ]);
      for (const row of rows) visibleChannels.add(row.id);
    }

    ws.send(
      JSON.stringify({
        type: 'ready',
        presences: online,
        voice: roomSnapshot().filter((entry) => visibleChannels.has(entry.channelId)),
      }),
    );

    if (first) {
      await sendToPeers(userId, { type: 'presence', userId, status: getPresence(userId) });
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      void handle(msg);
    });

    ws.on('close', () => {
      void (async () => {
        const last = removeSocket(userId, ws);
        if (!last) return;
        const left = leaveAllRooms(userId);
        for (const channelId of left) {
          const guildId = await guildIdForChannel(channelId);
          if (guildId) {
            await broadcastGuild(guildId, { type: 'voice:leave', channelId, userId });
          }
        }
        setPresence(userId, 'offline');
        await sendToPeers(userId, { type: 'presence', userId, status: 'offline' });
      })().catch((error) => console.error('[ws] close', error.message));
    });

    ws.on('error', () => {
      /* socket errors are handled by close */
    });

    async function handle(msg) {
      try {
        switch (msg.type) {
          case 'status': {
            if (typeof msg.status !== 'string') return;
            if (!['online', 'idle', 'dnd', 'invisible'].includes(msg.status)) return;
            setPresence(userId, msg.status);
            await run('UPDATE users SET status = $1 WHERE id = $2', [msg.status, userId]);
            await sendToPeers(userId, { type: 'presence', userId, status: msg.status });
            return;
          }

          case 'typing': {
            const channelId = String(msg.channelId ?? '');
            const guildId = await guildIdForChannel(channelId);
            if (!guildId) return;
            if (!(await guildIdsForUser(userId)).includes(guildId)) return;
            await broadcastGuild(
              guildId,
              { type: 'typing', channelId, userId, displayName: user.displayName },
              userId,
            );
            return;
          }

          case 'voice:join': {
            const channelId = String(msg.channelId ?? '');
            const guildId = await guildIdForChannel(channelId);
            if (!guildId || !(await guildIdsForUser(userId)).includes(guildId)) return;
            const existing = roomMembers(channelId).filter((id) => id !== userId).length;
            if (existing >= MAX_PARTICIPANTS - 1) {
              sendToUser(userId, {
                type: 'voice:error',
                message: 'That voice room is full (8 people).',
              });
              return;
            }

            // Announce every room this user leaves before the new join. Listeners
            // then drop the old peer first and never show the user in two rooms.
            for (const oldChannelId of leaveAllRooms(userId)) {
              const oldGuildId = await guildIdForChannel(oldChannelId);
              if (oldGuildId) {
                await broadcastGuild(oldGuildId, {
                  type: 'voice:leave',
                  channelId: oldChannelId,
                  userId,
                });
              }
            }

            joinRoom(channelId, userId, {
              muted: Boolean(msg.muted),
              deafened: Boolean(msg.deafened),
            });
            const members = roomMembers(channelId);
            sendToUser(userId, {
              type: 'voice:joined',
              channelId,
              peers: members.filter((id) => id !== userId),
            });
            await broadcastGuild(
              guildId,
              {
                type: 'voice:join',
                channelId,
                userId,
                muted: Boolean(msg.muted),
                deafened: Boolean(msg.deafened),
              },
              userId,
            );
            return;
          }

          case 'voice:leave': {
            const channelId = String(msg.channelId ?? '');
            const guildId = await guildIdForChannel(channelId);
            if (!guildId) return;
            leaveRoom(channelId, userId);
            await broadcastGuild(guildId, { type: 'voice:leave', channelId, userId });
            return;
          }

          case 'voice:state': {
            const channelId = String(msg.channelId ?? '');
            const guildId = await guildIdForChannel(channelId);
            if (!guildId) return;
            const patch = {};
            if (typeof msg.muted === 'boolean') patch.muted = msg.muted;
            if (typeof msg.deafened === 'boolean') patch.deafened = msg.deafened;
            updateRoomState(channelId, userId, patch);
            await broadcastGuild(
              guildId,
              { type: 'voice:state', channelId, userId, ...patch },
              userId,
            );
            return;
          }

          case 'rtc': {
            const to = String(msg.to ?? '');
            if (!to || !msg.data) return;
            if (!(await channelExists(String(msg.channelId ?? '')))) return;
            sendToUser(to, {
              type: 'rtc',
              from: userId,
              channelId: msg.channelId,
              data: msg.data,
            });
            return;
          }

          case 'ping': {
            ws.send(JSON.stringify({ type: 'pong', at: Date.now() }));
            return;
          }

          default:
            return;
        }
      } catch (error) {
        console.error('[ws]', msg.type, error.message);
      }
    }
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState === 1) ws.ping();
    }
  }, 25_000);
  heartbeat.unref();

  wss.on('close', () => clearInterval(heartbeat));

  return wss;
}
