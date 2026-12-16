// Live socket counts, per-person and per-address caps, and rate limits.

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

/** True while both the person and their address are under their socket caps. */
export function canOpenSocket(userId, ip) {
  return (
    (socketsByUser.get(userId) ?? 0) < MAX_SOCKETS_PER_USER &&
    (socketsByIp.get(ip) ?? 0) < MAX_SOCKETS_PER_IP
  );
}

export function registerSocket(userId, ip) {
  bump(socketsByUser, userId, 1);
  bump(socketsByIp, ip, 1);
  liveConnections += 1;
}

export function unregisterSocket(userId, ip) {
  bump(socketsByUser, userId, -1);
  bump(socketsByIp, ip, -1);
  liveConnections = Math.max(0, liveConnections - 1);
}

export function noteSlowDownClose() {
  slowDownCloses += 1;
}

export { MAX_MESSAGES_PER_WINDOW, MESSAGE_WINDOW_MS, RING_TIMEOUT_MS };
