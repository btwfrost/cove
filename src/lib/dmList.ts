import type { DmSummary } from './types';

/**
 * A fresh list wins, but a conversation the socket already added is kept when
 * the server answer is a moment behind. That race used to close the open
 * thread for a blink and looked like a refresh.
 */
const recentLocalDms = new Map<string, number>();
const RECENT_DM_MS = 15_000;

/** A conversation the socket or the create flow just added. */
export function markRecentDm(dmId: string) {
  recentLocalDms.set(dmId, Date.now());
}

/** The local conversations a fresh server answer is allowed to miss. */
export function recentDmIds(now = Date.now()): Set<string> {
  const ids = new Set<string>();
  for (const [id, at] of recentLocalDms) {
    if (now - at <= RECENT_DM_MS) ids.add(id);
    else recentLocalDms.delete(id);
  }
  return ids;
}

export function mergeDmList(
  current: DmSummary[],
  incoming: DmSummary[],
  keepLocal: Set<string> = new Set(),
): DmSummary[] {
  if (incoming.length === 0) return current.filter((entry) => keepLocal.has(entry.dm.id));
  const fresh = new Set(incoming.map((entry) => entry.dm.id));
  const localOnly = current.filter(
    (entry) => !fresh.has(entry.dm.id) && keepLocal.has(entry.dm.id),
  );
  return localOnly.length ? [...localOnly, ...incoming] : incoming;
}

/** Moves a conversation to the top after a new message, without a refetch. */
export function touchDmList(current: DmSummary[], dmId: string): DmSummary[] {
  const index = current.findIndex((entry) => entry.dm.id === dmId);
  if (index <= 0) return current;
  return [current[index], ...current.slice(0, index), ...current.slice(index + 1)];
}
