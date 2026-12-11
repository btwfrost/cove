// One place for every rate limit.
//
// A window starts with the first request from a key, counts for its length,
// then starts again. Slow mode uses the same idea with a limit of one: the
// window begins at the last accepted message, and a refused attempt does not
// move it.
//
// Keys share one map. A key says what is counted, so the same person can have
// a read budget and a write budget at the same time:
//   api:<ip>       general reads
//   write:<ip>     writes
//   heavy:<ip>     the page shell and the pictures
//   msg:<user>     one action per person
//   slow:<user>:<channel>
//   push:<ip>

/** @type {Map<string, { count: number, startedAt: number, windowMs: number }>} */
const windows = new Map();

/** How long a key may sit untouched before the sweep drops it. */
const SWEEP_MS = 60_000;

function windowFor(key, windowMs, time) {
  let entry = windows.get(key);
  if (!entry || time - entry.startedAt >= entry.windowMs) {
    entry = { count: 0, startedAt: time, windowMs };
    windows.set(key, entry);
  }
  return entry;
}

/**
 * Counts one use of a key and says whether it is still allowed.
 * A refused use still counts, so a script cannot slip in when a window ends.
 */
export function take(key, max, windowMs) {
  const entry = windowFor(key, windowMs, Date.now());
  entry.count += 1;
  return entry.count <= max;
}

/** Whole seconds left in the current window, at least one while it is open. */
export function waitSeconds(key) {
  const entry = windows.get(key);
  if (!entry) return 0;
  const left = entry.windowMs - (Date.now() - entry.startedAt);
  return left > 0 ? Math.max(1, Math.ceil(left / 1000)) : 0;
}

/** Uses left in the current window. A key with no window has the full budget. */
export function remaining(key, max) {
  const entry = windows.get(key);
  return Math.max(0, max - (entry?.count ?? 0));
}

/** Drops finished windows so a busy day cannot grow the map without bound. */
export function sweep(time = Date.now()) {
  for (const [key, entry] of windows) {
    if (time - entry.startedAt >= entry.windowMs) windows.delete(key);
  }
}

setInterval(() => sweep(), SWEEP_MS).unref();

/** Only for tests and checks: forget everything. */
export function resetLimits() {
  windows.clear();
}
