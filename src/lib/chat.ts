import { api } from './api';
import { touchDmList } from './dmList';
import { collectBackfill, mergeInTimeOrder, withOrderedMessage } from './messageOrder';
import { nextLastSeen, nextPresence } from './presence';
import { store, toast } from './store';
import type { Guild, Message, PresenceStatus, User } from './types';

/**
 * Loads the newest page of a channel. `refresh` is for a reconnect: it keeps
 * what is already on screen and adds the messages that arrived while the tab
 * was cut off, in time order, so a long outage leaves no hole.
 */
// Two parts of the app ask for the first page at the same time (boot and the
// open channel). Sharing one request stops a late answer from replacing older
// pages that the reader's restore already loaded.
type LoadRecord = { promise: Promise<boolean>; open: boolean };
const initialLoads = new Map<string, LoadRecord>();
const loadTickets = new Map<string, number>();
// Pages read in the background while another channel was open. The time lets
// a later open skip a fresh read when the page is still young.
const warmedChannels = new Map<string, number>();
const WARM_FRESH_MS = 30_000;

function clearMessagesError(channelId: string) {
  store.set((state) => {
    if (!state.messagesError[channelId]) return {};
    const messagesError = { ...state.messagesError };
    delete messagesError[channelId];
    return { messagesError };
  });
}

export function loadMessages(
  channelId: string,
  refresh = false,
  markReadAfter = true,
): Promise<boolean> {
  const running = initialLoads.get(channelId);
  if (running) {
    // A hover or a background warm read that is slow must never hold up an
    // open click. An open read waits only for another open read.
    if (!markReadAfter || running.open) return running.promise;
  }

  const state = store.get();
  const known = state.messages[channelId];
  // An empty cached page can belong to a warm read that is still running. It
  // must not leave the open channel on its skeleton, so start a real open read.
  const emptyWarmCache = Boolean(known && known.length === 0 && markReadAfter && running && !running.open);
  if (known && !refresh && !emptyWarmCache) {
    // A role change can make a cached composer wrong. Read the one flag.
    if (state.canSendStale[channelId]) void refreshChannelAccess(channelId);
    if (markReadAfter) markRead(channelId);
    const warmedAt = warmedChannels.get(channelId);
    if (warmedAt !== undefined) {
      warmedChannels.delete(channelId);
      // Socket updates keep a warm page current. Only an older one needs a
      // catch-up read, and it must not delay the words already on screen.
      if (Date.now() - warmedAt > WARM_FRESH_MS) {
        void loadMessages(channelId, true, false).then((loaded) => {
          if (loaded && store.get().activeChannelId === channelId) markRead(channelId);
        });
      }
    }
    return Promise.resolve(true);
  }

  const accessVersionAtStart = accessVersions.get(channelId) ?? 0;
  const loadTicket = (loadTickets.get(channelId) ?? 0) + 1;
  loadTickets.set(channelId, loadTicket);
  if (markReadAfter) clearMessagesError(channelId);
  store.set((current) => ({
    messagesLoading: { ...current.messagesLoading, [channelId]: true },
  }));
  const task = (async () => {
    try {
      const data = await api.messages(channelId);
      // A newer open read for this channel makes this answer stale. It must
      // not replace the words the newer read is about to show.
      if (loadTickets.get(channelId) !== loadTicket) return false;
      let fetched = data.messages;
      // A reconnect after a long outage can miss more than one page. Walk back
      // until a page overlaps the messages already on screen, so the hole is
      // closed, not just the newest page. Twelve pages is a safe limit.
      if (refresh && known && known.length > 0) {
        fetched = await collectBackfill(
          { messages: fetched, hasMore: data.hasMore },
          known[0].createdAt,
          (before) => api.messages(channelId, before),
        );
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
          canSendStale: accessChanged ? current.canSendStale : canSendStale,
        };
      });
      if (loadTickets.get(channelId) === loadTicket) clearMessagesError(channelId);
      // A tab in the background must not mark messages it never showed as read.
      if (markReadAfter && (!refresh || !document.hidden)) markRead(channelId);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load messages.';
      // A hover prefetch or a background warm read is allowed to fail quietly.
      // An open click shows the error and offers a retry.
      if (markReadAfter && loadTickets.get(channelId) === loadTicket) {
        store.set((current) => ({
          messagesError: { ...current.messagesError, [channelId]: message },
        }));
        toast(message, 'error');
      }
      return false;
    } finally {
      if (loadTickets.get(channelId) === loadTicket) {
        store.set((current) => {
          const messagesLoading = { ...current.messagesLoading };
          delete messagesLoading[channelId];
          return { messagesLoading };
        });
      }
    }
  })();
  const record: LoadRecord = { promise: task, open: markReadAfter };
  initialLoads.set(channelId, record);
  task.finally(() => {
    // A click can replace a prefetch record before the prefetch ends. The old
    // read must not delete the newer one.
    if (initialLoads.get(channelId) === record) initialLoads.delete(channelId);
  });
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
      const { canSend } = await api.channelAccess(channelId);
      if (accessVersions.get(channelId) !== version) return;
      store.set((state) => {
        const canSendStale = { ...state.canSendStale };
        delete canSendStale[channelId];
        return {
          canSend: { ...state.canSend, [channelId]: canSend },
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

let warmRun = 0;
let warmTimer: number | null = null;

/** Reads the first page of the other visible text channels after the open one.
 * Small servers have a handful of channels, so this makes most clicks show
 * their words at once instead of waiting on one request. It is silent, marks
 * nothing read, pauses in a hidden tab, and stops on a metered network. */
export function cancelWarmReads() {
  warmRun += 1;
  if (warmTimer) {
    window.clearTimeout(warmTimer);
    warmTimer = null;
  }
}

export function warmGuildChannels(guildId: string) {
  const run = ++warmRun;
  if (warmTimer) window.clearTimeout(warmTimer);
  const guild = store.get().guilds.find((g) => g.id === guildId);
  if (!guild) return;
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  if (connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? '')) return;

  const queue = guild.channels
    .filter((channel) => channel.type === 'text' && !store.get().messages[channel.id])
    .slice(0, 12);
  if (!queue.length) return;
  let index = 0;

  const next = () => {
    if (run !== warmRun) return;
    const state = store.get();
    if (state.phase !== 'ready' || state.activeGuildId !== guildId || state.view !== 'guild') {
      return;
    }
    if (document.hidden) {
      warmTimer = window.setTimeout(next, 1000);
      return;
    }
    // Let the open channel finish first; a slow link must not feel the warm reads.
    if (state.activeChannelId && initialLoads.has(state.activeChannelId)) {
      warmTimer = window.setTimeout(next, 400);
      return;
    }
    const channel = queue[index++];
    if (!channel) return;
    if (state.messages[channel.id] || initialLoads.has(channel.id)) {
      warmTimer = window.setTimeout(next, 250);
      return;
    }
    void loadMessages(channel.id, false, false)
      .then((loaded) => {
        if (loaded) warmedChannels.set(channel.id, Date.now());
      })
      .finally(() => {
        if (run === warmRun) warmTimer = window.setTimeout(next, 250);
      });
  };

  // Give the open channel the connection first.
  warmTimer = window.setTimeout(next, 900);
}

export async function loadOlder(channelId: string) {
  const state = store.get();
  const current = state.messages[channelId] ?? [];
  if (!current.length || state.hasMore[channelId] === false) return;
  try {
    const data = await api.messages(channelId, current[0].createdAt);
    store.set((snapshot) => ({
      messages: { ...snapshot.messages, [channelId]: [...data.messages, ...(snapshot.messages[channelId] ?? [])] },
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
  const newest = messages && messages.length
    ? messages[messages.length - 1].createdAt
    : state.channelMeta[channelId] ?? Date.now();
  if ((state.readState[channelId] ?? 0) >= newest && state.readState[channelId]) return;

  store.set((snapshot) => ({
    readState: { ...snapshot.readState, [channelId]: Math.max(snapshot.readState[channelId] ?? 0, newest) },
  }));
  const existing = readTimers.get(channelId);
  if (existing) window.clearTimeout(existing);
  const timer = window.setTimeout(() => {
    readTimers.delete(channelId);
    void api.markRead(channelId, newest).catch(() => undefined);
  }, 700);
  readTimers.set(channelId, timer);
}

type OutgoingFile = {
  id: string;
  url: string;
  type: 'image' | 'video' | 'file';
  name?: string;
  size?: number;
};

export async function sendMessage(
  channelId: string,
  content: string,
  replyTo?: ReplyTarget,
  media?: OutgoingFile[] | null,
): Promise<boolean> {
  const state = store.get();
  const user = state.user;
  const files = media ?? [];
  if (!user || (!content.trim() && files.length === 0)) return false;

  const id = crypto.randomUUID();
  const optimistic: Message = {
    id,
    channelId,
    authorId: user.id,
    content: content.trim(),
    createdAt: Date.now(),
    editedAt: null,
    reactions: {},
    pending: true,
    attachments: files.map(({ url, type, name, size }) => ({ url, type, name, size })),
    mediaUrl: files[0]?.url ?? null,
    mediaType: files[0]?.type ?? null,
    mediaName: files[0]?.name ?? null,
    mediaSize: files[0]?.size ?? null,
    ...(replyTo ? { replyTo: { ...replyTo }, replyCount: 0 } : {}),
  };
  store.set((snapshot) => {
    const list = [...(snapshot.messages[channelId] ?? []), optimistic];
    return {
      messages: {
        ...snapshot.messages,
        [channelId]: replyTo
          ? list.map((m) =>
              m.id === replyTo.id ? { ...m, replyCount: (m.replyCount ?? 0) + 1 } : m,
            )
          : list,
      },
    };
  });

  try {
    const body = {
      content: content.trim(),
      id,
      ...(files.length ? { mediaIds: files.map((file) => file.id) } : {}),
      ...(replyTo ? { replyTo: replyTo.id } : {}),
    };
    const { message } = await api.sendMessage(
      channelId,
      body as { content: string; id: string; mediaIds?: string[] },
    );
    replaceMessage(message);
    return true;
  } catch (error) {
    store.set((snapshot) => ({
      messages: {
        ...snapshot.messages,
        [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Message failed to send.', 'error');
    return false;
  }
}

/**
 * Sends a picked GIF as a picture. The server fetches and stores it; the
 * message holds no link text. A short fetch keeps the API client untouched.
 */
async function postGif(path: string, body: { gif: string; id: string }) {
  const response = await fetch(`/api${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as { message?: Message; error?: string } | null;
  if (!response.ok || !data?.message) {
    throw new Error(data?.error ?? 'Could not send that GIF.');
  }
  return data.message;
}

export async function sendGif(channelId: string, gifUrl: string): Promise<boolean> {
  const user = store.get().user;
  if (!user) return false;
  const id = crypto.randomUUID();
  const optimistic: Message = {
    id,
    channelId,
    authorId: user.id,
    content: '',
    createdAt: Date.now(),
    editedAt: null,
    reactions: {},
    pending: true,
    // The chosen address shows at once; the saved copy replaces it.
    mediaUrl: gifUrl,
    mediaType: 'image',
  };
  store.set((snapshot) => ({
    messages: { ...snapshot.messages, [channelId]: [...(snapshot.messages[channelId] ?? []), optimistic] },
  }));
  try {
    const message = await postGif(`/channels/${channelId}/messages`, { gif: gifUrl, id });
    replaceMessage(message);
    return true;
  } catch (error) {
    store.set((snapshot) => ({
      messages: {
        ...snapshot.messages,
        [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Could not send that GIF.', 'error');
    return false;
  }
}

export async function sendDmGif(dmId: string, gifUrl: string): Promise<boolean> {
  const user = store.get().user;
  if (!user) return false;
  const id = crypto.randomUUID();
  const optimistic: Message = {
    id,
    channelId: dmId,
    dmId,
    authorId: user.id,
    content: '',
    createdAt: Date.now(),
    editedAt: null,
    reactions: {},
    pending: true,
    mediaUrl: gifUrl,
    mediaType: 'image',
  };
  store.set((snapshot) => ({
    dmMessages: { ...snapshot.dmMessages, [dmId]: [...(snapshot.dmMessages[dmId] ?? []), optimistic] },
  }));
  try {
    const message = await postGif(`/dms/${dmId}/messages`, { gif: gifUrl, id });
    replaceDmMessage(dmId, { ...message, dmId });
    store.set((state) => ({ dms: touchDmList(state.dms, dmId) }));
    return true;
  } catch (error) {
    store.set((snapshot) => ({
      dmMessages: {
        ...snapshot.dmMessages,
        [dmId]: (snapshot.dmMessages[dmId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Could not send that GIF.', 'error');
    return false;
  }
}

export type ReplyTarget = { id: string; authorName: string; content: string };

/** The parent and its replies, for the side panel. */
export async function loadReplies(messageId: string): Promise<{
  parent: Message;
  replies: Message[];
} | null> {
  try {
    const response = await fetch(`/api/messages/${messageId}/replies`, {
      credentials: 'same-origin',
    });
    if (!response.ok) return null;
    return (await response.json()) as { parent: Message; replies: Message[] };
  } catch {
    return null;
  }
}

export function replaceMessage(message: Message) {
  store.set((snapshot) => {
    const list = snapshot.messages[message.channelId];
    if (!list) return {};
    const exists = list.some((m) => m.id === message.id);
    // A retried event between machines can arrive late. Keep the list in time
    // order so the message lands where it belongs, not under newer ones.
    const next = withOrderedMessage(list, exists ? { ...message, pending: false } : message);
    // A new reply makes the parent say one more reply, without a reload.
    const parentId = message.replyTo?.id;
    return {
      messages: {
        ...snapshot.messages,
        [message.channelId]:
          !exists && parentId
            ? next.map((m) =>
                m.id === parentId ? { ...m, replyCount: (m.replyCount ?? 0) + 1 } : m,
              )
            : next,
      },
    };
  });
}

export async function editMessage(messageId: string, content: string) {
  try {
    const { message } = await api.editMessage(messageId, content);
    replaceMessage(message);
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not edit the message.', 'error');
    return null;
  }
}

export async function deleteMessage(channelId: string, messageId: string) {
  removeMessage(channelId, messageId);
  try {
    await api.deleteMessage(messageId);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not delete the message.', 'error');
  }
}

export async function reactTo(messageId: string, emoji: string) {
  try {
    const { message, role, granted } = await api.react(messageId, emoji);
    replaceMessage(message);
    if (role) {
      toast(
        granted ? `You now have the ${role.name} role.` : `The ${role.name} role was removed.`,
        'success',
      );
    }
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not react.', 'error');
    return null;
  }
}

/** Reads the reaction roles of one channel. A missing list means none. */
export async function loadReactionRoles(channelId: string, force = false) {
  if (!force && store.get().reactionRoles[channelId]) return;
  try {
    const { roles } = await api.channelReactionRoles(channelId);
    store.set((current) => ({
      reactionRoles: { ...current.reactionRoles, [channelId]: roles },
    }));
  } catch {
    /* a role list is a hint, not the message itself */
  }
}

export function removeMessage(channelId: string, messageId: string) {  store.set((snapshot) => ({
    messages: {
      ...snapshot.messages,
      [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== messageId),
    },
    channelMeta: { ...snapshot.channelMeta },
  }));
}

export function upsertGuild(guild: Guild) {
  store.set((snapshot) => {
    const exists = snapshot.guilds.some((g) => g.id === guild.id);
    const guilds = exists ? snapshot.guilds.map((g) => (g.id === guild.id ? guild : g)) : [...snapshot.guilds, guild];
    const activeGuildId = exists ? snapshot.activeGuildId : guild.id;
    const text = guild.channels.find((c) => c.type === 'text');
    return {
      guilds,
      activeGuildId,
      activeChannelId: exists ? snapshot.activeChannelId : text ? text.id : snapshot.activeChannelId,
    };
  });
  const state = store.get();
  if (state.activeChannelId) markRead(state.activeChannelId);
}

export function removeGuild(guildId: string) {
  store.set((snapshot) => {
    const guilds = snapshot.guilds.filter((g) => g.id !== guildId);
    if (snapshot.activeGuildId !== guildId) return { guilds };
    const next = guilds[0] ?? null;
    const channel = next ? next.channels.find((c) => c.type === 'text') : null;
    return {
      guilds,
      activeGuildId: next ? next.id : null,
      activeChannelId: channel ? channel.id : null,
    };
  });
  const state = store.get();
  if (state.activeChannelId) void loadMessages(state.activeChannelId);
}

export function addMemberToGuild(guildId: string, user: User & { role: Guild['role'] }) {
  store.set((snapshot) => ({
    guilds: snapshot.guilds.map((guild) =>
      guild.id === guildId && !guild.members.some((m) => m.id === user.id)
        ? { ...guild, members: [...guild.members, user] }
        : guild,
    ),
  }));
}

/* --------------------------------------------------------------------- dms */

const dmLoads = new Map<string, Promise<void>>();

export function loadDmMessages(dmId: string, markReadAfter = true): Promise<void> {
  if (store.get().dmMessages[dmId]) {
    if (markReadAfter) markDmRead(dmId);
    return Promise.resolve();
  }
  const running = dmLoads.get(dmId);
  if (running) {
    if (markReadAfter) {
      void running.then(() => {
        if (store.get().activeDmId === dmId) markDmRead(dmId);
      });
    }
    return running;
  }
  const task = (async () => {
    try {
      const { messages } = await api.dmMessages(dmId);
      store.set((state) => ({
        dmMessages: { ...state.dmMessages, [dmId]: messages.map((m) => ({ ...m, dmId })) },
      }));
      // A hover must not clear a badge; a click during the hover still should.
      if (markReadAfter) markDmRead(dmId);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not load this conversation.', 'error');
    }
  })();
  dmLoads.set(dmId, task);
  void task.finally(() => dmLoads.delete(dmId));
  return task;
}

/** Loads a conversation on a short hover, without clearing its unread badge. */
export function prefetchDm(dmId: string) {
  if (store.get().dmMessages[dmId]) return;
  void loadDmMessages(dmId, false);
}

const dmReadTimers = new Map<string, number>();

export function markDmRead(dmId: string) {
  const state = store.get();
  const list = state.dmMessages[dmId] ?? [];
  const newest = list.length ? list[list.length - 1].createdAt : Date.now();
  if ((state.dmRead[dmId] ?? 0) >= newest && state.dmRead[dmId]) return;
  store.set((snapshot) => ({
    dmRead: { ...snapshot.dmRead, [dmId]: Math.max(snapshot.dmRead[dmId] ?? 0, newest) },
    dms: snapshot.dms.map((entry) =>
      entry.dm.id === dmId ? { ...entry, unread: 0 } : entry,
    ),
  }));
  const existing = dmReadTimers.get(dmId);
  if (existing) window.clearTimeout(existing);
  const timer = window.setTimeout(() => {
    dmReadTimers.delete(dmId);
    void api.markDmRead(dmId, newest).catch(() => undefined);
  }, 700);
  dmReadTimers.set(dmId, timer);
}

export async function sendDmMessage(
  dmId: string,
  content: string,
  media?: OutgoingFile[] | null,
): Promise<boolean> {
  const user = store.get().user;
  const files = media ?? [];
  if (!user || (!content.trim() && files.length === 0)) return false;
  const id = crypto.randomUUID();
  const optimistic: Message = {
    id,
    channelId: dmId,
    dmId,
    authorId: user.id,
    content: content.trim(),
    createdAt: Date.now(),
    editedAt: null,
    reactions: {},
    pending: true,
    attachments: files.map(({ url, type, name, size }) => ({ url, type, name, size })),
    mediaUrl: files[0]?.url ?? null,
    mediaType: files[0]?.type ?? null,
    mediaName: files[0]?.name ?? null,
    mediaSize: files[0]?.size ?? null,
  };
  store.set((snapshot) => ({
    dmMessages: { ...snapshot.dmMessages, [dmId]: [...(snapshot.dmMessages[dmId] ?? []), optimistic] },
  }));
  try {
    const { message } = await api.sendDm(dmId, {
      content: content.trim(),
      id,
      mediaIds: files.map((file) => file.id),
    });
    replaceDmMessage(dmId, { ...message, dmId });
    store.set((state) => ({ dms: touchDmList(state.dms, dmId) }));
    return true;
  } catch (error) {
    store.set((snapshot) => ({
      dmMessages: {
        ...snapshot.dmMessages,
        [dmId]: (snapshot.dmMessages[dmId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Message failed to send.', 'error');
    return false;
  }
}

export function replaceDmMessage(dmId: string, message: Message) {
  store.set((snapshot) => {
    const list = snapshot.dmMessages[dmId];
    if (!list) return {};
    const exists = list.some((m) => m.id === message.id);
    return {
      dmMessages: {
        ...snapshot.dmMessages,
        [dmId]: withOrderedMessage(
          list,
          exists ? { ...message, dmId, pending: false } : { ...message, dmId },
        ),
      },
    };
  });
}

export async function editDmMessage(dmId: string, messageId: string, content: string) {
  try {
    const { message } = await api.editDm(dmId, messageId, content);
    replaceDmMessage(dmId, message);
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not edit the message.', 'error');
    return null;
  }
}

export async function deleteDmMessage(dmId: string, messageId: string) {
  store.set((snapshot) => ({
    dmMessages: {
      ...snapshot.dmMessages,
      [dmId]: (snapshot.dmMessages[dmId] ?? []).filter((m) => m.id !== messageId),
    },
  }));
  try {
    await api.deleteDm(dmId, messageId);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not delete the message.', 'error');
  }
}

export function setPresence(userId: string, status: string, at?: number, stale = false) {
  store.set((snapshot) => {
    // A presence event can take a retry and arrive late, after the person
    // already left. An answer older than the one on screen is ignored.
    const next = nextPresence(snapshot.presenceAt[userId] ?? 0, status, at, Date.now());
    if (!next) return {};
    return {
      presence: { ...snapshot.presence, [userId]: next.status as PresenceStatus },
      presenceAt: { ...snapshot.presenceAt, [userId]: next.at },
      presenceStale: {
        ...snapshot.presenceStale,
        [userId]: stale && next.status !== 'offline',
      },
      lastSeenAt: nextLastSeen(snapshot.lastSeenAt, userId, status, next.status, next.at),
    };
  });
}

