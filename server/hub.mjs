import { guildIdsForUser, guildMemberIds } from './rooms.mjs';
import { channelAccess } from './perms.mjs';

/** @type {Map<string, Set<import('ws').WebSocket>>} */
const sockets = new Map();

/** @type {Map<string, string>} */
const presence = new Map();

export function addSocket(userId, ws) {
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
  return userIds
    .filter((id) => sockets.has(id))
    .map((id) => ({ userId: id, status: getPresence(id) }));
}

function send(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export function sendToUser(userId, payload) {
  const set = sockets.get(userId);
  if (!set) return;
  for (const ws of set) send(ws, payload);
}

export function sendToUsers(userIds, payload) {
  for (const id of new Set(userIds)) sendToUser(id, payload);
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
  for (const id of ids) {
    if (id === exceptUserId) continue;
    const access = await channelAccess(channelId, guildId, id, 'viewChannel');
    if (access.ok) sendToUser(id, payload);
  }
}

export function socketCount() {
  return sockets.size;
}
