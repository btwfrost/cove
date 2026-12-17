import { api } from './api';
import { touchDmList } from './dmList';
import { withOrderedMessage } from './messageOrder';
import { nextLastSeen, nextPresence } from './presence';
import { store, toast } from './store';
import type { Message, PresenceStatus } from './types';
import { createWarmQueue, postGif, type OutgoingFile } from './chatCore';

const dmLoads = new Map<string, Promise<void>>();

function setDmLoading(dmId: string, loading: boolean) {
  store.set((state) => {
    const dmMessagesLoading = { ...state.dmMessagesLoading };
    const dmMessagesError = { ...state.dmMessagesError };
    let changed = false;
    if (loading) {
      if (!dmMessagesLoading[dmId]) {
        dmMessagesLoading[dmId] = true;
        changed = true;
      }
      if (dmMessagesError[dmId]) {
        delete dmMessagesError[dmId];
        changed = true;
      }
    } else if (dmMessagesLoading[dmId]) {
      delete dmMessagesLoading[dmId];
      changed = true;
    }
    if (!changed) return {};
    return { dmMessagesLoading, dmMessagesError };
  });
}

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
  setDmLoading(dmId, true);
  const task = (async () => {
    try {
      const { messages } = await api.dmMessages(dmId);
      store.set((state) => {
        const dmMessagesError = { ...state.dmMessagesError };
        delete dmMessagesError[dmId];
        return {
          dmMessages: { ...state.dmMessages, [dmId]: messages.map((m) => ({ ...m, dmId })) },
          dmMessagesError,
        };
      });
      // A hover must not clear a badge; a click during the hover still should.
      if (markReadAfter) markDmRead(dmId);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load this conversation.';
      store.set((state) => ({
        dmMessagesError: { ...state.dmMessagesError, [dmId]: message },
      }));
      // A background warm read fails quietly; an open conversation says why.
      if (markReadAfter) toast(message, 'error');
    } finally {
      setDmLoading(dmId, false);
    }
  })();
  dmLoads.set(dmId, task);
  void task.finally(() => dmLoads.delete(dmId));
  return task;
}

const dmWarm = createWarmQueue();

/** Reads the first page of the first few conversations after the list lands.
 * A DM click then shows its words at once, like a channel that was warmed. */
export function warmDmList() {
  const ids = store
    .get()
    .dms.slice(0, 4)
    .map((entry) => entry.dm.id)
    .filter((id) => !store.get().dmMessages[id]);
  dmWarm.start({
    ids,
    delay: 500,
    gap: 150,
    ready: () => store.get().phase === 'ready',
    has: (id) => Boolean(store.get().dmMessages[id] || dmLoads.has(id)),
    load: (id) => loadDmMessages(id, false),
  });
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
    dmMessages: {
      ...snapshot.dmMessages,
      [dmId]: [...(snapshot.dmMessages[dmId] ?? []), optimistic],
    },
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
    dmMessages: {
      ...snapshot.dmMessages,
      [dmId]: [...(snapshot.dmMessages[dmId] ?? []), optimistic],
    },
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
