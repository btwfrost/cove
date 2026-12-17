import { api } from './api';
import {
  CACHE_REFRESH_MS,
  channelCacheAge,
  channelLoads as loads,
  markChannelLoaded,
} from './messageCache';
import { collectBackfill, mergeInTimeOrder } from './messageOrder';
import { store, toast } from './store';
import { createWarmQueue } from './chatCore';
import { loadReactionRoles } from './messageActions';

/**
 * Loads the newest page of a channel. `refresh` is for a reconnect: it keeps
 * what is already on screen and adds the messages that arrived while the tab
 * was cut off, in time order, so a long outage leaves no hole.
 */
function clearMessagesError(channelId: string) {
  store.set((state) => {
    if (!state.messagesError[channelId]) return {};
    const messagesError = { ...state.messagesError };
    delete messagesError[channelId];
    return { messagesError };
  });
}

function setLoading(channelId: string, loading: boolean) {
  store.set((state) => {
    if (Boolean(state.messagesLoading[channelId]) === loading) return {};
    const messagesLoading = { ...state.messagesLoading };
    if (loading) messagesLoading[channelId] = true;
    else delete messagesLoading[channelId];
    return { messagesLoading };
  });
}

export function loadMessages(
  channelId: string,
  refresh = false,
  markReadAfter = true,
): Promise<boolean> {
  const state = store.get();
  const known = state.messages[channelId];
  if (known && !refresh) {
    // The page is already here. Show it now; never cover it with a skeleton.
    if (state.canSendStale[channelId]) void refreshChannelAccess(channelId);
    if (markReadAfter) {
      clearMessagesError(channelId);
      markRead(channelId);
    }
    if (channelCacheAge(channelId) > CACHE_REFRESH_MS) {
      void loadMessages(channelId, true, false).then((loaded) => {
        if (
          loaded &&
          markReadAfter &&
          store.get().activeChannelId === channelId &&
          !document.hidden
        ) {
          markRead(channelId);
        }
      });
    }
    return Promise.resolve(true);
  }

  const { claim, reused } = loads.start(channelId, markReadAfter);
  if (reused) return claim.promise;

  const accessVersionAtStart = accessVersions.get(channelId) ?? 0;
  if (markReadAfter) {
    clearMessagesError(channelId);
    setLoading(channelId, true);
  }
  const task = (async () => {
    try {
      const data = await api.messages(channelId, undefined, claim.controller.signal);
      if (!loads.isCurrent(channelId, claim)) return false;
      let fetched = data.messages;
      // A reconnect after a long outage can miss more than one page. Walk back
      // until a page overlaps the messages already on screen, so the hole is
      // closed, not just the newest page. Twelve pages is a safe limit.
      if (refresh && known && known.length > 0) {
        fetched = await collectBackfill(
          { messages: fetched, hasMore: data.hasMore },
          known[0].createdAt,
          (before) => api.messages(channelId, before, claim.controller.signal),
        );
        if (!loads.isCurrent(channelId, claim)) return false;
      }
      store.set((current) => {
        const before = current.messages[channelId];
        const list = refresh && before ? mergeInTimeOrder(before, fetched) : fetched;
        // A role change may have happened while this page was on its way.
        // Then the access answer is newer than this page, and must win.
        const accessChanged =
          (accessVersions.get(channelId) ?? 0) !== accessVersionAtStart;
        const canSendStale = { ...current.canSendStale };
        if (!accessChanged) delete canSendStale[channelId];
        return {
          messages: { ...current.messages, [channelId]: list },
          hasMore:
            refresh && before ? current.hasMore : { ...current.hasMore, [channelId]: data.hasMore },
          canSend: accessChanged
            ? current.canSend
            : { ...current.canSend, [channelId]: data.canSend !== false },
          canCreatePolls: accessChanged
            ? current.canCreatePolls
            : { ...current.canCreatePolls, [channelId]: data.canCreatePolls !== false },
          canPin: accessChanged
            ? current.canPin
            : { ...current.canPin, [channelId]: data.canPin === true },
          canManageMessages: accessChanged
            ? current.canManageMessages
            : {
                ...current.canManageMessages,
                [channelId]: data.canManageMessages === true,
              },
          canSendStale: accessChanged ? current.canSendStale : canSendStale,
        };
      });
      markChannelLoaded(channelId);
      clearMessagesError(channelId);
      // A tab in the background must not mark messages it never showed as read.
      if (markReadAfter && (!refresh || !document.hidden)) markRead(channelId);
      return true;
    } catch (error) {
      // A newer read has taken over. Its answer, not this error, is the one
      // the reader should see.
      if (!loads.isCurrent(channelId, claim)) return false;
      const message = error instanceof Error ? error.message : 'Could not load messages.';
      // A hover prefetch or a background warm read is allowed to fail quietly.
      if (markReadAfter) {
        store.set((current) => ({
          messagesError: { ...current.messagesError, [channelId]: message },
        }));
        toast(message, 'error');
      }
      return false;
    } finally {
      if (loads.finish(channelId, claim) && markReadAfter) setLoading(channelId, false);
    }
  })();
  claim.promise = task;
  return task;
}

let accessTicket = 0;
const accessVersions = new Map<string, number>();

/** Marks a channel's write access as needing a fresh read. */
export function markChannelAccessStale(channelIds: string[]) {
  if (!channelIds.length) return;
  store.set((state) => {
    const next = { ...state.canSendStale };
    for (const id of channelIds) {
      next[id] = true;
      // An answer that is already on its way may be older than this change.
      accessVersions.set(id, ++accessTicket);
    }
    return { canSendStale: next };
  });
}

/** A permission change can arrive while a cached channel is open. One tiny
 * read keeps the composer and the server in agreement. Only the newest read
 * may write, so a late answer cannot bring back an old permission. */
export function refreshChannelAccess(channelId: string): Promise<void> {
  if (!channelId) return Promise.resolve();
  const version = ++accessTicket;
  accessVersions.set(channelId, version);
  return (async () => {
    try {
      const access = await api.channelAccess(channelId);
      if (accessVersions.get(channelId) !== version) return;
      store.set((state) => {
        const canSendStale = { ...state.canSendStale };
        delete canSendStale[channelId];
        return {
          canSend: { ...state.canSend, [channelId]: access.canSend },
          canCreatePolls: {
            ...state.canCreatePolls,
            [channelId]: access.canCreatePolls !== false,
          },
          canPin: { ...state.canPin, [channelId]: access.canPin === true },
          canManageMessages: {
            ...state.canManageMessages,
            [channelId]: access.canManageMessages === true,
          },
          canSendStale,
        };
      });
    } catch {
      /* keep the last value; the next open reads it again */
    }
  })();
}

/** Loads a channel before the click, so its messages are already in hand. */
export function prefetchChannel(channelId: string) {
  if (store.get().messages[channelId]) {
    if (store.get().canSendStale[channelId]) void refreshChannelAccess(channelId);
    return;
  }
  // Hovering is not opening: never clear an unread badge from a prefetch.
  void loadMessages(channelId, false, false);
  void loadReactionRoles(channelId);
}

const guildWarm = createWarmQueue();

/** Stops the channel warm queue when the reader opens a channel. */
export function cancelWarmReads() {
  guildWarm.cancel();
}

/** Reads the first page of the other visible text channels after the open one.
 * Small servers have a handful of channels, so this makes most clicks show
 * their words at once instead of waiting on one request. */
export function warmGuildChannels(guildId: string) {
  const guild = store.get().guilds.find((g) => g.id === guildId);
  if (!guild) {
    guildWarm.cancel();
    return;
  }
  const ids = guild.channels
    .filter((channel) => channel.type === 'text' && !store.get().messages[channel.id])
    .slice(0, 12)
    .map((channel) => channel.id);
  guildWarm.start({
    ids,
    delay: 250,
    gap: 120,
    ready: () => {
      const state = store.get();
      return state.phase === 'ready' && state.activeGuildId === guildId && state.view === 'guild';
    },
    busy: () => {
      const state = store.get();
      return Boolean(state.activeChannelId && loads.has(state.activeChannelId));
    },
    has: (id) => Boolean(store.get().messages[id] || loads.has(id)),
    load: (id) => loadMessages(id, false, false),
  });
}

export async function loadOlder(channelId: string) {
  const state = store.get();
  const current = state.messages[channelId] ?? [];
  if (!current.length || state.hasMore[channelId] === false) return;
  try {
    const data = await api.messages(channelId, current[0].createdAt);
    store.set((snapshot) => ({
      messages: {
        ...snapshot.messages,
        [channelId]: [...data.messages, ...(snapshot.messages[channelId] ?? [])],
      },
      hasMore: { ...snapshot.hasMore, [channelId]: data.hasMore },
    }));
  } catch {
    /* ignore */
  }
}

const readTimers = new Map<string, number>();

export function markRead(channelId: string) {
  const state = store.get();
  const messages = state.messages[channelId];
  const newest =
    messages && messages.length
      ? messages[messages.length - 1].createdAt
      : state.channelMeta[channelId] ?? Date.now();
  if ((state.readState[channelId] ?? 0) >= newest && state.readState[channelId]) return;

  store.set((snapshot) => ({
    readState: {
      ...snapshot.readState,
      [channelId]: Math.max(snapshot.readState[channelId] ?? 0, newest),
    },
  }));
  const existing = readTimers.get(channelId);
  if (existing) window.clearTimeout(existing);
  const timer = window.setTimeout(() => {
    readTimers.delete(channelId);
    void api.markRead(channelId, newest).catch(() => undefined);
  }, 700);
  readTimers.set(channelId, timer);
}
