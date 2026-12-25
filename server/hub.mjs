import { guildIdsForUser, guildMemberIds } from './rooms.mjs';
import { channelAccess } from './perms.mjs';
import { BUS_ON, forwardEvent, remoteOnlineIds } from './bus.mjs';
import { all } from './db.mjs';
import { friendIds } from './friends.mjs';
import { gatewayFrameFor, isGatewayFrame } from './botEvents.mjs';
import { recordBotDispatch } from './botDispatch.mjs';

/** @type {Map<string, Set<import('ws').WebSocket>>} */
const sockets = new Map();

/** @type {Map<string, string>} */
const presence = new Map();

export function addSocket(userId, ws, sessionToken = null) {
  // The session token lets a password change close the other devices without
  // closing the browser that made the change.
  ws.sessionToken = sessionToken;
  let set = sockets.get(userId);
  if (!set) {
    set = new Set();
    sockets.set(userId, set);
  }
  set.add(ws);
}

export function removeSocket(userId, ws) {
  const set = sockets.get(userId);
  if (!set) return true;
  set.delete(ws);
  if (set.size === 0) {
    sockets.delete(userId);
    return true;
  }
  return false;
}

/**
 * Ends every live socket for one account. A deleted session row stops new
 * HTTP requests, but an already-open socket authenticated only when it
 * connected; a recovery must also close those sockets. The client sees 4401
 * and returns to the sign-in screen instead of reconnecting with an old cookie.
 */
export function closeUserSockets(userId, reason = 'session revoked', { keepToken = null } = {}) {
  const set = sockets.get(userId);
  if (!set) return 0;
  let closed = 0;
  for (const ws of [...set]) {
    if (keepToken && ws.sessionToken === keepToken) continue;
    try {
      if (ws.readyState === 1) {
        ws.close(4401, reason);
        closed += 1;
        const timer = setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            /* already gone */
          }
        }, 2_000);
        timer.unref?.();
      }
    } catch {
      /* one broken socket must not stop the others */
    }
  }
  return closed;
}

/** Ends one session's open sockets without touching the account's other devices. */
export function closeSessionSockets(token, reason = 'signed out') {
  if (!token) return 0;
  let closed = 0;
  for (const set of sockets.values()) {
    for (const ws of [...set]) {
      if (ws.sessionToken !== token) continue;
      try {
        if (ws.readyState === 1) {
          ws.close(4401, reason);
          closed += 1;
          const timer = setTimeout(() => {
            try {
              ws.terminate();
            } catch {
              /* already gone */
            }
          }, 2_000);
          timer.unref?.();
        }
      } catch {
        /* one broken socket must not stop the others */
      }
    }
  }
  return closed;
}

export function isOnline(userId) {
  return sockets.has(userId);
}

export function hasSockets(userId) {
  return sockets.has(userId);
}

export function setPresence(userId, status) {
  presence.set(userId, status);
  return status;
}

export function getPresence(userId) {
  return presence.get(userId) ?? (sockets.has(userId) ? 'online' : 'offline');
}

export function presenceSnapshot(userIds) {
  const at = Date.now();
  return userIds
    .filter((id) => sockets.has(id))
    .map((id) => ({ userId: id, status: getPresence(id), at, stale: false }));
}

/**
 * The same list, plus everyone who holds a socket on another machine. A peer
 * cannot report a custom status here, so those people show as online.
 */
export async function onlineSnapshot(userIds) {
  const local = new Map(presenceSnapshot(userIds).map((one) => [one.userId, one]));
  if (!BUS_ON) return [...local.values()];
  const remote = await remoteOnlineIds();
  for (const id of userIds) {
    if (local.has(id)) continue;
    const seen = remote.get(id);
    if (seen)
      local.set(id, { userId: id, status: 'online', at: seen.at, stale: seen.stale });
  }
  return [...local.values()];
}

/** Everyone with a socket on this machine. */
export function localOnlineIds() {
  return [...sockets.keys()];
}

function send(ws, payload) {
  if (ws.readyState !== 1) return;
  let out = payload;
  // A bot socket speaks the gateway protocol, not the browser event names.
  // This runs on local delivery and on events forwarded from other machines.
  if (ws.coveIsBot === true && !isGatewayFrame(payload)) {
    out = gatewayFrameFor(payload);
    if (!out) return;
  }
  ws.send(JSON.stringify(out));
}

/** Local delivery only. A forwarded event goes through this and stops here. */
export function deliverLocal(userIds, payload) {
  for (const id of new Set(userIds)) {
    const set = sockets.get(id);
    if (!set) continue;
    for (const ws of set) send(ws, payload);
  }
}

export function sendToUser(userId, payload) {
  const set = sockets.get(userId);
  if (set) for (const ws of set) send(ws, payload);
  forwardEvent([userId], payload);
}

export function sendToUsers(userIds, payload) {
  const ids = [...new Set(userIds)];
  deliverLocal(ids, payload);
  forwardEvent(ids, payload);
}

/**
 * Everyone who should see this user's presence and small profile changes:
 * people in a shared server, accepted friends and direct-message partners,
 * never a person who blocked them or whom they blocked. A direct message can
 * outlive a friendship, so its two people are included on their own.
 */
export async function audienceOf(userId) {
  const ids = new Set();
  for (const guildId of await guildIdsForUser(userId)) {
    for (const memberId of await guildMemberIds(guildId)) ids.add(memberId);
  }
  for (const id of await friendIds(userId)) ids.add(id);
  const dmPeers = await all(
    `SELECT CASE WHEN user_a = $1 THEN user_b ELSE user_a END AS id
       FROM dms WHERE user_a = $1 OR user_b = $1
     UNION
     SELECT other.user_id AS id
       FROM dm_members mine
       JOIN dm_members other ON other.dm_id = mine.dm_id AND other.user_id <> mine.user_id
      WHERE mine.user_id = $1`,
    [userId],
  );
  for (const row of dmPeers) ids.add(row.id);
  ids.delete(userId);
  if (ids.size === 0) return [];
  const rows = await all(
    `SELECT u.id FROM users u
      WHERE u.id = ANY($1::text[])
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $2 AND b.blocked_id = u.id)
              OR (b.blocker_id = u.id AND b.blocked_id = $2)
        )`,
    [[...ids], userId],
  );
  return rows.map((row) => row.id);
}

/** Everyone who should hear a small update about the user. */
export async function sendToPeers(userId, payload) {
  sendToUsers(await audienceOf(userId), payload);
}

export async function broadcastGuild(guildId, payload, exceptUserId) {
  const ids = (await guildMemberIds(guildId)).filter((id) => id !== exceptUserId);
  sendToUsers(ids, payload);
}

/**
 * Sends an event about one channel only to the people who may see it. A
 * hidden channel never leaks a message, a reaction or a typing line.
 */
export async function broadcastChannel(channelId, guildId, payload, exceptUserId) {
  const ids = (await guildMemberIds(guildId)).filter((id) => id !== exceptUserId);
  // The permission reads are independent, so they share one wait instead of
  // one full round trip per member. A warm cache answers without a query.
  const grants = await Promise.all(
    ids.map((id) => channelAccess(channelId, guildId, id, 'viewChannel')),
  );
  const allowed = ids.filter((_, index) => grants[index].ok);
  // Bots with an active gateway session get a sequenced copy that survives a
  // short disconnect, so a resumed socket can replay this event.
  const frame = gatewayFrameFor(payload);
  let botIds = [];
  if (frame) {
    const bots = await all(
      'SELECT id FROM users WHERE id = ANY($1::text[]) AND is_bot = TRUE',
      [allowed],
    );
    botIds = bots.map((row) => row.id);
  }
  const botSet = new Set(botIds);
  if (botIds.length) {
    const key = dedupeKeyFor(frame);
    const recorded = await recordBotDispatch(botIds, frame.event, frame.data, key).catch(() => []);
    for (const entry of recorded) sendToUser(entry.botId, entry.frame);
  }
  // One event for the whole audience, and one bus post, not one per member.
  sendToUsers(
    allowed.filter((id) => !botSet.has(id)),
    payload,
  );
}

function dedupeKeyFor(frame) {
  const id = frame?.data?.id ?? null;
  if (!id) return null;
  // Message updates carry their own state and must not collapse when two
  // edits share a timestamp.
  if (frame.event === 'MESSAGE_UPDATE') return null;
  return `${frame.event}:${id}`;
}

export function socketCount() {
  return sockets.size;
}
