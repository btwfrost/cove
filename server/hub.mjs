import { guildIdsForUser, guildMemberIds } from './rooms.mjs';
import { channelAccess } from './perms.mjs';
import { BUS_ON, forwardEvent, remoteOnlineIds } from './bus.mjs';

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
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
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

/** Everyone who shares at least one guild with the user. */
export async function sendToPeers(userId, payload) {
  const ids = new Set();
  for (const guildId of await guildIdsForUser(userId)) {
    for (const memberId of await guildMemberIds(guildId)) ids.add(memberId);
  }
  ids.delete(userId);
  sendToUsers([...ids], payload);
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
  const ids = await guildMemberIds(guildId);
  const allowed = [];
  for (const id of ids) {
    if (id === exceptUserId) continue;
    const access = await channelAccess(channelId, guildId, id, 'viewChannel');
    if (access.ok) allowed.push(id);
  }
  // One event for the whole audience, and one bus post, not one per member.
  sendToUsers(allowed, payload);
}

export function socketCount() {
  return sockets.size;
}
