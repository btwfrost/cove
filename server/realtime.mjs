import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { all, one, run } from './db.mjs';
import { readToken, userByToken } from './auth.mjs';
import { botFromRequest, botScopes } from './bots.mjs';
import {
  addSocket,
  audienceOf,
  broadcastGuild,
  getPresence,
  onlineSnapshot,
  presenceSnapshot,
  hasSockets,
  broadcastChannel,
  removeSocket,
  sendToPeers,
  sendToUser,
  setPresence,
} from './hub.mjs';
import { channelAccess, viewableChannelIds } from './perms.mjs';
import { dmById, dmForUser, dmMemberIds, otherMember } from './dm.mjs';
import { isBlockedEither } from './friends.mjs';
import { visitorAddressOf } from './client-ip.mjs';
import { notifyUser } from './push.mjs';
import {
  MAX_PARTICIPANTS,
  guildIdForChannel,
  guildIdsForUser,
  guildMemberIds,
  joinRoom,
  leaveAllRooms,
  leaveRoom,
  roomMembers,
  roomMembersAll,
  roomSnapshot,
  roomSnapshotAll,
  updateRoomState,
} from './rooms.mjs';
import { forgetRemoteVoice } from './bus.mjs';
import { take } from './rate.mjs';

function queryToken(request) {
  try {
    return new URL(String(request.url ?? ''), 'http://cove.local').searchParams.get('token');
  } catch {
    return null;
  }
}

function cookieToken(request) {
  const raw = request.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === 'cove_session') {
      try {
        const token = decodeURIComponent(part.slice(idx + 1).trim());
        return /^[A-Za-z0-9._~-]{1,200}$/.test(token) ? token : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function peersOf(userId) {
  return audienceOf(userId);
}

// Abuse guards. A user can open a handful of tabs; a script gets refused.
// An office, a school or a mobile network can put many real people behind
// one address, so the address gets a roomier cap than one person.
const MAX_SOCKETS_PER_USER = 20;
const MAX_SOCKETS_PER_IP = 100;
const MAX_MESSAGES_PER_WINDOW = 40;
const MESSAGE_WINDOW_MS = 10_000;
// A group ring stops after 30 seconds. The server owns the missed-call entry,
// so a closed tab, an offline phone, a Do Not Disturb member and a reloaded
// page still get the entry. Tests shorten this through the environment.
const RING_TIMEOUT_MS = Math.max(100, Number(process.env.COVE_RING_TIMEOUT_MS) || 30_000);

/** @type {Map<string, number>} */
const socketsByUser = new Map();
/** @type {Map<string, number>} */
const socketsByIp = new Map();

let liveConnections = 0;
let slowDownCloses = 0;

/** Open sockets across every client, for the status page. */
export function connectionCount() {
  return liveConnections;
}

/**
 * Sockets closed because one client sent frames too fast. A rise here is a
 * signal that a real client is bursting (a call starting, for example), so the
 * status page shows it and the canary can watch it.
 */
export function slowDownCloseCount() {
  return slowDownCloses;
}

function bump(map, key, delta) {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

const DM_ROOM_PREFIX = 'dm:';
const HANGOUT_ROOM_PREFIX = 'hangout:';

/** A room is a channel id, `dm:<dmId>` for a call, or `hangout:<id>`. */
function isDmRoom(roomId) {
  return roomId.startsWith(DM_ROOM_PREFIX);
}

function isHangoutRoom(roomId) {
  return roomId.startsWith(HANGOUT_ROOM_PREFIX);
}

function dmIdOf(roomId) {
  return roomId.slice(DM_ROOM_PREFIX.length);
}

function hangoutIdOf(roomId) {
  return roomId.slice(HANGOUT_ROOM_PREFIX.length);
}

/** True while a timeout in this server blocks voice and typing. */
async function memberTimedOut(guildId, userId) {
  const row = await one(
    'SELECT 1 AS n FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 AND until > $3',
    [guildId, userId, Date.now()],
  );
  return Boolean(row);
}

/**
 * Who may be in this room. Null means no. A channel needs membership of its
 * guild; a dm call needs the caller to be one of the two people in the thread.
 */
async function roomContext(roomId, userId) {
  if (isDmRoom(roomId)) {
    const dm = await dmForUser(dmIdOf(roomId), userId);
    if (!dm) return null;
    // A block also ends calling in a one to one thread. Groups stay reachable
    // for the other members even when two of them have blocked each other.
    if (!dm.is_group) {
      const peerId = otherMember(dm, userId);
      if (peerId && (await isBlockedEither(userId, peerId))) return null;
    }
    return { dm };
  }
  if (isHangoutRoom(roomId)) {
    // A hangout call is open only to the people in that hangout, and nobody
    // may join a hangout that holds someone who blocked them. The row is the
    // whole rule; there are no channel overrides to ask about.
    const hangoutId = hangoutIdOf(roomId);
    const member = await one(
      'SELECT 1 AS ok FROM hangout_members WHERE hangout_id = $1 AND user_id = $2',
      [hangoutId, userId],
    );
    if (!member) return null;
    const blocked = await one(
      `SELECT 1 AS ok
         FROM hangout_members hm
         JOIN blocks b
           ON (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
           OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
        WHERE hm.hangout_id = $1 AND hm.user_id <> $2
        LIMIT 1`,
      [hangoutId, userId],
    );
    return blocked ? null : { hangoutId };
  }
  const channel = await one('SELECT guild_id, type FROM channels WHERE id = $1', [roomId]);
  if (!channel || channel.type !== 'voice') return null;
  const guildId = channel.guild_id;
  if (!guildId) return null;
  if (!(await guildIdsForUser(userId)).includes(guildId)) return null;
  // A timeout keeps a person out of voice until it ends.
  if (await memberTimedOut(guildId, userId)) return { timeout: true };
  // A voice room in a hidden channel is as private as the channel itself.
  const seen = await channelAccess(roomId, guildId, userId, 'viewChannel');
  if (!seen.ok) return null;
  return { guildId };
}

/** Sends a voice event to the right audience: a guild, or the two people in a dm. */
async function announce(roomId, payload, exceptUserId) {
  if (isDmRoom(roomId)) {
    const dm = await dmById(dmIdOf(roomId));
    if (!dm) return;
    for (const id of await dmMemberIds(dm.id)) {
      if (id !== exceptUserId) sendToUser(id, payload);
    }
    return;
  }
  if (isHangoutRoom(roomId)) {
    const actor = String(payload.userId ?? exceptUserId ?? '');
    const rows = await all(
      `SELECT hm.user_id FROM hangout_members hm
        WHERE hm.hangout_id = $1
          AND ($2 = '' OR NOT EXISTS (
            SELECT 1 FROM blocks b
             WHERE (b.blocker_id = $2 AND b.blocked_id = hm.user_id)
                OR (b.blocker_id = hm.user_id AND b.blocked_id = $2)
          ))`,
      [hangoutIdOf(roomId), actor],
    );
    for (const row of rows) {
      if (row.user_id !== exceptUserId) sendToUser(row.user_id, payload);
    }
    return;
  }
  const guildId = await guildIdForChannel(roomId);
  // Only people who can see the room hear about it. A hidden voice room must
  // not show its members to a denied member.
  if (guildId) await broadcastChannel(roomId, guildId, payload, exceptUserId);
}

async function endCallIfEmpty(roomId) {
  if (!isDmRoom(roomId) || (await roomMembersAll(roomId)).length > 0) return;
  const dm = await dmById(dmIdOf(roomId));
  if (!dm) return;
  for (const id of await dmMemberIds(dm.id)) sendToUser(id, { type: 'dm:call-end', dmId: dm.id });
}

/** Tells every group member whether a call is open and how many are in it. */
async function syncCallActive(roomId) {
  if (!isDmRoom(roomId)) return;
  const dm = await dmById(dmIdOf(roomId));
  if (!dm || !dm.is_group) return;
  const count = (await roomMembersAll(roomId)).length;
  const payload = {
    type: 'dm:call-active',
    dmId: dm.id,
    channelId: roomId,
    active: count > 0,
    count,
  };
  for (const id of await dmMemberIds(dm.id)) sendToUser(id, payload);
}

function clientIp(request) {
  // Same rule as the HTTP side: a forwarded address counts only when the
  // request really came through Cloudflare.
  return visitorAddressOf(request);
}

export function attachRealtime(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', async (ws, request) => {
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

    const token = cookieToken(request) ?? readToken(request);
    let user = await userByToken(token).catch(() => null);
    let isBot = false;
    // A bot has no cookie. It may send its token in the Authorization header
    // or in the query string, because a browser WebSocket cannot set headers.
    if (!user) {
      const fromQuery = queryToken(request);
      const botRequest = fromQuery
        ? { headers: { authorization: `Bearer ${fromQuery}` } }
        : request;
      const bot = await botFromRequest(botRequest).catch(() => null);
      if (bot) {
        user = bot;
        isBot = true;
      }
    }
    if (!user) {
      ws.close(4401, 'signed out');
      return;
    }
    // A write-only bot may send messages but may not listen to them.
    if (isBot && !botScopes(user).includes('read')) {
      ws.close(4403, 'read scope required');
      return;
    }

    const userId = user.id;
    ws.coveUserId = userId;
    ws.coveIsBot = isBot;

    if ((socketsByUser.get(userId) ?? 0) >= MAX_SOCKETS_PER_USER) {
      ws.close(1013, 'Too many connections');
      return;
    }
    if ((socketsByIp.get(ip) ?? 0) >= MAX_SOCKETS_PER_IP) {
      ws.close(1013, 'Too many connections');
      return;
    }

    bump(socketsByUser, userId, 1);
    bump(socketsByIp, ip, 1);
    liveConnections += 1;

    ws.on('close', () => {
      bump(socketsByUser, userId, -1);
      bump(socketsByIp, ip, -1);
      liveConnections = Math.max(0, liveConnections - 1);
    });

    const first = !hasSockets(userId);
    addSocket(userId, ws, token);
    // A bot is online while its socket is open, even though its saved status
    // stays offline so it does not look like a person who forgot to leave.
    if (first) setPresence(userId, isBot ? 'online' : user.status);

    const peers = await peersOf(userId);
    // Ask the other machines straight away, but do not hold the first frame
    // for their answer. A slow region must not make a new socket wait.
    const regions = Promise.all([onlineSnapshot(peers), roomSnapshotAll()]).catch(() => null);

    const visibleChannels = new Set();
    for (const guildId of await guildIdsForUser(userId)) {
      const rows = await all("SELECT id FROM channels WHERE guild_id = $1 AND type = 'voice'", [
        guildId,
      ]);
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

    let windowStartedAt = Date.now();
    let messagesInWindow = 0;
    // Call setup is a burst of ICE and negotiation frames, often well over the
    // chat budget. It gets its own roomier cap; extra frames are dropped, not
    // closed, because closing the socket would end a healthy call.
    const MAX_RTC_PER_WINDOW = 320;
    let rtcWindowAt = Date.now();
    let rtcInWindow = 0;
    let joinWindowAt = Date.now();
    let joinsInWindow = 0;

    const onMessage = (raw) => {
      // Bots listen. They act through the HTTPS API, which checks scopes.
      if (isBot) return;

      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      const now = Date.now();
      if (msg.type === 'rtc') {
        if (now - rtcWindowAt >= MESSAGE_WINDOW_MS) {
          rtcWindowAt = now;
          rtcInWindow = 0;
        }
        rtcInWindow += 1;
        if (rtcInWindow > MAX_RTC_PER_WINDOW) return;
      } else {
        if (now - windowStartedAt >= MESSAGE_WINDOW_MS) {
          windowStartedAt = now;
          messagesInWindow = 0;
        }
        messagesInWindow += 1;
        if (messagesInWindow > MAX_MESSAGES_PER_WINDOW) {
          slowDownCloses += 1;
          console.warn('[ws] slow down close', userId);
          ws.close(1008, 'Slow down');
          return;
        }
      }
      void handle(msg);
    };

    ws.off('message', holdEarly);
    ws.on('message', onMessage);
    for (const raw of earlyFrames) onMessage(raw);

    ws.on('close', () => {
      void (async () => {
        const last = removeSocket(userId, ws);
        if (!last) return;
        const left = leaveAllRooms(userId);
        if (left.length > 0) forgetRemoteVoice();
        for (const roomId of left) {
          await announce(roomId, { type: 'voice:leave', channelId: roomId, userId });
          await endCallIfEmpty(roomId);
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

    async function handle(msg) {
      try {
        switch (msg.type) {
          case 'status': {
            if (typeof msg.status !== 'string') return;
            if (!['online', 'idle', 'dnd', 'invisible'].includes(msg.status)) return;
            setPresence(userId, msg.status);
            await run('UPDATE users SET status = $1 WHERE id = $2', [msg.status, userId]);
            await sendToPeers(userId, { type: 'presence', userId, status: msg.status, at: Date.now() });
            return;
          }

          case 'typing': {
            const channelId = String(msg.channelId ?? '');
            const guildId = await guildIdForChannel(channelId);
            if (!guildId) return;
            if (!(await guildIdsForUser(userId)).includes(guildId)) return;
            // The HTTP typing route blocks this too; the socket must not be a
            // second, quieter way around a timeout or a hidden channel.
            if (await memberTimedOut(guildId, userId)) return;
            if (!(await channelAccess(channelId, guildId, userId, 'viewChannel')).ok) return;
            await broadcastChannel(
              channelId,
              guildId,
              { type: 'typing', channelId, userId, displayName: user.displayName },
              userId,
            );
            return;
          }

          case 'voice:join': {
            const roomId = String(msg.channelId ?? '');
            const now2 = Date.now();
            if (now2 - joinWindowAt >= MESSAGE_WINDOW_MS) {
              joinWindowAt = now2;
              joinsInWindow = 0;
            }
            joinsInWindow += 1;
            if (joinsInWindow > 15) {
              sendToUser(userId, { type: 'voice:error', message: 'Too many voice joins. Wait a moment.' });
              return;
            }

            const access = await roomContext(roomId, userId);
            if (access?.timeout) {
              sendToUser(userId, {
                type: 'voice:error',
                message: 'You are timed out in this server.',
              });
              return;
            }
            if (!access) {
              if (isDmRoom(roomId)) {
                sendToUser(userId, { type: 'voice:error', message: 'That call is not yours to join.' });
              }
              return;
            }

            if (access.dm && !access.dm.is_group) {
              const peerId = otherMember(access.dm, userId);
              if (peerId && (await isBlockedEither(userId, peerId))) {
                sendToUser(userId, { type: 'voice:error', message: 'You cannot call this person.' });
                return;
              }
            }

            // A one to one call is two people, a group call holds every member
            // up to ten, and a channel room holds eight. People in other
            // regions sit in the same room, so they count too.
            const dmMembersList = access.dm ? await dmMemberIds(access.dm.id) : [];
            const dmCap = access.dm
              ? access.dm.is_group
                ? Math.min(10, Math.max(2, dmMembersList.length))
                : 2
              : MAX_PARTICIPANTS;
            const existing = (await roomMembersAll(roomId)).filter((id) => id !== userId).length;
            if (access.dm ? existing >= dmCap : existing >= MAX_PARTICIPANTS - 1) {
              sendToUser(userId, {
                type: 'voice:error',
                message: access.dm
                  ? access.dm.is_group
                    ? 'That call is full.'
                    : 'That call already has two people.'
                  : 'That voice room is full (8 people).',
              });
              return;
            }

            // Announce every room this user leaves before the new join. Listeners
            // then drop the old peer first and never show the user in two rooms.
            for (const oldRoomId of leaveAllRooms(userId)) {
              await announce(oldRoomId, { type: 'voice:leave', channelId: oldRoomId, userId });
              forgetRemoteVoice();
              await endCallIfEmpty(oldRoomId);
              await syncCallActive(oldRoomId);
            }

            joinRoom(roomId, userId, {
              muted: Boolean(msg.muted),
              deafened: Boolean(msg.deafened),
            });
            forgetRemoteVoice();
            const members = await roomMembersAll(roomId);
            // A second check after joining closes the race where two people
            // take the last seat at once.
            if (
              (access.dm && members.length > dmCap) ||
              (!access.dm && members.length > MAX_PARTICIPANTS)
            ) {
              leaveRoom(roomId, userId);
              forgetRemoteVoice();
              sendToUser(userId, {
                type: 'voice:error',
                message: access.dm
                  ? access.dm.is_group
                    ? 'That call is full.'
                    : 'That call already has two people.'
                  : 'That voice room is full (8 people).',
              });
              return;
            }
            sendToUser(userId, {
              type: 'voice:joined',
              channelId: roomId,
              peers: members.filter((id) => id !== userId),
            });
            await announce(
              roomId,
              {
                type: 'voice:join',
                channelId: roomId,
                userId,
                muted: Boolean(msg.muted),
                deafened: Boolean(msg.deafened),
              },
              userId,
            );

            await syncCallActive(roomId);
            if (access.dm) {
              const roomNow = await roomMembersAll(roomId);
              // A first caller rings the group. A later joiner does not ring the
              // members already in the call, and a one to one call still rings
              // the other person until they answer.
              const targets = access.dm.is_group
                ? existing === 0
                  ? dmMembersList.filter((id) => id !== userId && !roomNow.includes(id))
                  : []
                : [otherMember(access.dm, userId)].filter(
                    (id) => id && id !== userId && !roomNow.includes(id),
                  );
              // People on Do Not Disturb still see the open call card, but
              // their tabs and phones do not ring.
              const statuses = new Map(
                targets.length
                  ? (
                      await all('SELECT id, status FROM users WHERE id = ANY($1::text[])', [
                        targets,
                      ])
                    ).map((row) => [row.id, row.status])
                  : [],
              );
              for (const targetId of targets) {
                if (statuses.get(targetId) === 'dnd') continue;
                sendToUser(targetId, {
                  type: 'dm:call',
                  dmId: access.dm.id,
                  channelId: roomId,
                  from: {
                    id: userId,
                    displayName: user.displayName,
                    avatarUrl: user.avatarUrl ?? null,
                    avatarColor: user.avatarColor,
                  },
                  at: Date.now(),
                });
                // A closed tab or a phone in a pocket still rings. A calm tab
                // already shows the call card, so it does not get a second alert.
                if (!hasSockets(targetId))
                  void notifyUser(targetId, {
                    title: 'Incoming call',
                    body: `${user.displayName} is calling you`,
                    url: `/dm/${access.dm.id}`,
                    tag: `call-${access.dm.id}`,
                  });
              }
              if (access.dm.is_group && targets.length > 0) {
                const dmId = access.dm.id;
                const timer = setTimeout(async () => {
                  try {
                    const present = await roomMembersAll(roomId);
                    // The caller ended the call before the ring ran out.
                    if (present.length === 0) return;
                    const stillThere = new Set(present);
                    const absent = targets.filter((id) => !stillThere.has(id));
                    if (absent.length === 0) return;
                    const memberRows = await all(
                      'SELECT user_id FROM dm_members WHERE dm_id = $1 AND user_id = ANY($2::text[])',
                      [dmId, absent],
                    );
                    const members = new Set(memberRows.map((row) => row.user_id));
                    const at = Date.now();
                    for (const targetId of absent) {
                      if (!members.has(targetId)) continue;
                      const id = crypto.randomUUID();
                      await run(
                        'INSERT INTO dm_missed_calls (id, dm_id, user_id, caller_id, created_at) VALUES ($1, $2, $3, $4, $5)',
                        [id, dmId, targetId, userId, at],
                      );
                      await run('DELETE FROM dm_missed_calls WHERE user_id = $1 AND created_at < $2', [
                        targetId,
                        at - 7 * 24 * 60 * 60_000,
                      ]);
                      sendToUser(targetId, {
                        type: 'dm:missed',
                        dmId,
                        missed: {
                          id,
                          dmId,
                          createdAt: at,
                          caller: {
                            id: userId,
                            username: user.username,
                            displayName: user.displayName || user.username,
                            avatarColor: user.avatarColor ?? '#5865f2',
                            avatarUrl: user.avatarUrl ?? null,
                          },
                        },
                      });
                    }
                  } catch (error) {
                    console.error('[ring] missed call', error?.message ?? error);
                  }
                }, RING_TIMEOUT_MS);
                timer.unref?.();
              }
            }
            return;
          }

          case 'voice:leave': {
            const roomId = String(msg.channelId ?? '');
            if (!(await roomMembersAll(roomId)).includes(userId)) return;
            leaveRoom(roomId, userId);
            forgetRemoteVoice();
            await announce(roomId, { type: 'voice:leave', channelId: roomId, userId });
            await endCallIfEmpty(roomId);
            await syncCallActive(roomId);
            return;
          }

          case 'voice:state': {
            const roomId = String(msg.channelId ?? '');
            const context = await roomContext(roomId, userId);
            if (!context || context.timeout) return;
            if (!(await roomMembersAll(roomId)).includes(userId)) return;
            const patch = {};
            if (typeof msg.muted === 'boolean') patch.muted = msg.muted;
            if (typeof msg.deafened === 'boolean') patch.deafened = msg.deafened;
            updateRoomState(roomId, userId, patch);
            await announce(roomId, { type: 'voice:state', channelId: roomId, userId, ...patch }, userId);
            return;
          }

          case 'rtc': {
            const to = String(msg.to ?? '');
            const roomId = String(msg.channelId ?? '');
            if (!to || !msg.data || !roomId) return;
            const [mine, theirs] = await Promise.all([
              roomContext(roomId, userId),
              roomContext(roomId, to),
            ]);
            if (!mine || mine.timeout || !theirs || theirs.timeout) return;
            // Both people must actually be in this room. Access alone is not
            // enough: call setup must not reach a member who never joined.
            const members = await roomMembersAll(roomId);
            if (!members.includes(userId) || !members.includes(to)) return;
            sendToUser(to, {
              type: 'rtc',
              from: userId,
              channelId: roomId,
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
        const label =
          typeof msg?.type === 'string' && /^[a-z:-]{1,24}$/.test(msg.type) ? msg.type : 'event';
        console.error('[ws]', label, error?.message ?? 'failed');
      }
    }
  });

  let heartbeatTick = 0;
  const heartbeat = setInterval(() => {
    heartbeatTick += 1;
    for (const ws of wss.clients) {
      if (ws.readyState === 1) ws.ping();
    }
    // A logged-out or expired session must not keep receiving events on an
    // open socket. Logging out closes local sockets at once; this sweep also
    // covers session expiry and other regions within a few minutes.
    if (heartbeatTick % 6 === 0) {
      void (async () => {
        for (const ws of wss.clients) {
          if (ws.readyState !== 1 || ws.coveIsBot || !ws.sessionToken) continue;
          const valid = await userByToken(ws.sessionToken).catch(() => null);
          if (valid) continue;
          try {
            ws.close(4401, 'signed out');
            const timer = setTimeout(() => {
              try {
                ws.terminate();
              } catch {
                /* already gone */
              }
            }, 2_000);
            timer.unref?.();
          } catch {
            /* the next sweep or the close handler retries */
          }
        }
      })().catch(() => undefined);
    }
  }, 25_000);
  heartbeat.unref();

  wss.on('close', () => clearInterval(heartbeat));

  return wss;
}
