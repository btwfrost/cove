import { ChannelLoadGate } from './loadGate';

/**
 * One in-flight first-page read per channel. A background read may be shared;
 * an open click cancels it and starts its own.
 */
export const channelLoads = new ChannelLoadGate();

/** When the cached first page landed. A missing entry reads as very old. */
const loadedAt = new Map<string, number>();

export const CACHE_REFRESH_MS = 30_000;

export function markChannelLoaded(channelId: string, at = Date.now()) {
  loadedAt.set(channelId, at);
}

export function channelCacheAge(channelId: string) {
  return Date.now() - (loadedAt.get(channelId) ?? 0);
}
