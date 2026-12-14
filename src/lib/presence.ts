/**
 * Presence rules that do not touch the store, so a test can run them alone.
 */
import type { PresenceStatus } from './types';

/**
 * What a status dot should show. A saved status is a preference, not presence:
 * an account whose last choice was "online" is offline when it has no socket,
 * so the dot must not fall back to that saved value. The person sees their own
 * choice, and a bot stays online because it acts through the API.
 */
export function shownPresence(
  presence: Record<string, PresenceStatus>,
  person: { id: string; status?: PresenceStatus; isBot?: boolean },
  selfId?: string | null,
): PresenceStatus {
  if (person.isBot) return 'online';
  const live = presence[person.id];
  if (live) return live;
  if (selfId && person.id === selfId) return person.status ?? 'offline';
  return 'offline';
}

/**
 * The newest answer wins. An answer older than the one already shown is
 * ignored, so a retried event cannot put someone back online. A missing time
 * uses the moment the browser received the answer.
 */
export function nextPresence(
  currentAt: number,
  status: string,
  at: number | undefined,
  now: number,
): { status: string; at: number } | null {
  const when = Number.isFinite(at) && (at as number) > 0 ? (at as number) : now;
  if (when < currentAt) return null;
  return { status: status === 'invisible' ? 'offline' : status, at: when };
}

/**
 * The last time we knew a person was online. Going offline keeps it; going
 * invisible clears it, because the person does not want their activity shown.
 */
export function nextLastSeen(
  current: Record<string, number>,
  userId: string,
  rawStatus: string,
  status: string,
  at: number,
): Record<string, number> {
  if (rawStatus === 'invisible') {
    const next = { ...current };
    delete next[userId];
    return next;
  }
  if (status === 'offline') return current;
  return { ...current, [userId]: at };
}

/**
 * A short, calm label for someone who is not online now. The time is a server
 * time, so pass a clock that is corrected by the server offset.
 */
export function lastSeenLabel(at: number | undefined, now: number): string | null {
  if (!at || at <= 0) return null;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return 'Last seen just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `Last seen ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Last seen ${hours} h ago`;
  const days = Math.round(hours / 24);
  return `Last seen ${days} ${days === 1 ? 'day' : 'days'} ago`;
}
