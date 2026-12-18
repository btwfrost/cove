// Direct message list, message, read and friendship events.
import { markDmRead, replaceDmMessage } from '../../chat';
import { markRecentDm, touchDmList } from '../../dmList';
import { short, showNotice } from '../../notify';
import { playSound } from '../../sounds';
import {
  dropLocalDms,
  markDmLocal,
  pruneGroupDmState,
  refreshDms,
  refreshFriends,
  setActiveDm,
  store,
  toast,
} from '../../store';
import type { DirectMessage, Message, User } from '../../types';
import { leaveVoice } from '../../voice';

export function handleFriendChange(payload: Record<string, unknown>, type: string) {
  void refreshFriends();
  const peer = payload.peer as User | undefined;
  if (peer) {
    if (type === 'friend:request') {
      toast(`${peer.displayName} sent a friend request.`, 'info');
      playSound('friend');
    }
    if (type === 'friend:accept') toast(`${peer.displayName} is now on your list.`, 'success');
  }
}

export function handleDmCreate(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId);
  const message = payload.message as Message | undefined;
  const author = payload.author as User | undefined;
  const incoming = payload.dm as DirectMessage | undefined;
  if (dmId && !message && incoming?.id) {
    // Opening a conversation or starting a group sends no message. The
    // other people still need the row, or their first reply has nowhere to appear.
    const known = store.get().dms.some((entry) => entry.dm.id === incoming.id);
    if (!known) {
      markRecentDm(incoming.id);
      store.set((state) => ({ dms: [{ dm: incoming, unread: 0 }, ...state.dms] }));
    }
    return;
  }
  if (dmId && message) {
    const state = store.get();
    const silent = Boolean(payload.silent);
    if (
      !silent &&
      author &&
      author.id !== state.user?.id &&
      (!document.hasFocus() || state.activeDmId !== dmId)
    ) {
      playSound('dm');
    }
    if (
      !silent &&
      author &&
      author.id !== state.user?.id &&
      state.activeDmId !== dmId
    ) {
      showNotice(author.displayName, short(message.content), () => setActiveDm(dmId));
    }
    const loaded = Boolean(state.dmMessages[dmId]);
    if (loaded) {
      replaceDmMessage(dmId, { ...message, dmId, author: message.author ?? author ?? null });
    }
    // An open conversation is only read while the tab is in front. A
    // background tab still gets its count and shows it when the person returns.
    if (
      state.view === 'dms' &&
      state.activeDmId === dmId &&
      document.hasFocus() &&
      author?.id !== state.user?.id
    ) {
      markDmRead(dmId);
    }
    const known = state.dms.some((entry) => entry.dm.id === dmId);
    if (incoming?.id) {
      if (
        !known &&
        incoming.requestState === 'pending' &&
        author &&
        author.id !== state.user?.id
      ) {
        toast(`${author.displayName} sent you a message request.`, 'info');
      }
      const unread = Number(payload.unread);
      markRecentDm(dmId);
      store.set((snapshot) => {
        const viewing =
          snapshot.view === 'dms' && snapshot.activeDmId === dmId && document.hasFocus();
        const own = author?.id === snapshot.user?.id;
        const nextUnread = viewing || own ? 0 : Number.isFinite(unread) ? unread : 1;
        return {
          dms: touchDmList(
            snapshot.dms.some((entry) => entry.dm.id === dmId)
              ? snapshot.dms.map((entry) =>
                  entry.dm.id === dmId ? { ...entry, dm: incoming, unread: nextUnread } : entry,
                )
              : [{ dm: incoming, unread: nextUnread }, ...snapshot.dms],
            dmId,
          ),
        };
      });
    } else if (!known && author) {
      markRecentDm(dmId);
      store.set((snapshot) => ({
        dms: [
          {
            dm: { id: dmId, peer: author, isGroup: false, name: null },
            unread:
              author.id === snapshot.user?.id ||
              (snapshot.view === 'dms' && snapshot.activeDmId === dmId && document.hasFocus())
                ? 0
                : 1,
          },
          ...snapshot.dms,
        ],
      }));
    } else if (!author) {
      void refreshDms();
    } else {
      store.set((snapshot) => ({
        dms: touchDmList(
          snapshot.dms.map((entry) =>
            entry.dm.id === dmId &&
            author.id !== snapshot.user?.id &&
            (snapshot.view !== 'dms' ||
              snapshot.activeDmId !== dmId ||
              !document.hasFocus())
              ? { ...entry, unread: entry.unread + 1 }
              : entry,
          ),
          dmId,
        ),
      }));
      // The row is moved and updated here. Asking for the whole list again
      // made the sidebar refetch on every single message.
    }
  }
}

export function handleDmChange(payload: Record<string, unknown>) {
  const dm = payload.dm as DirectMessage | undefined;
  if (dm?.id) {
    const unread = Number(payload.unread);
    markRecentDm(dm.id);
    store.set((snapshot) => ({
      dms: snapshot.dms.some((entry) => entry.dm.id === dm.id)
        ? snapshot.dms.map((entry) =>
            entry.dm.id === dm.id
              ? { ...entry, dm, unread: Number.isFinite(unread) ? unread : entry.unread }
              : entry,
          )
        : [{ dm, unread: Number.isFinite(unread) ? unread : 0 }, ...snapshot.dms],
    }));
    pruneGroupDmState(dm);
  } else if (payload.dmId) {
    void refreshDms();
  }
}

export function handleDmRemoved(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId ?? '');
  if (!dmId) return;
  const state = store.get();
  const wasMember = state.dms.some((entry) => entry.dm.id === dmId);
  if (state.voice.channelId === `dm:${dmId}`) leaveVoice();
  dropLocalDms([dmId]);
  if (payload.reason === 'request-declined' || payload.silent) return;
  if (wasMember) toast('You are no longer in that group.', 'info');
}

export function handleDmUpdate(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId);
  const message = payload.message as Message | undefined;
  if (dmId && message) replaceDmMessage(dmId, { ...message, dmId });
}

export function handleDmDelete(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId);
  const messageId = String(payload.messageId ?? payload.id ?? '');
  const unread = Number(payload.unread);
  store.set((snapshot) => ({
    dmMessages: {
      ...snapshot.dmMessages,
      [dmId]: (snapshot.dmMessages[dmId] ?? []).filter((m) => m.id !== messageId),
    },
    dms: Number.isFinite(unread)
      ? snapshot.dms.map((entry) =>
          entry.dm.id === dmId ? { ...entry, unread: Math.max(0, unread) } : entry,
        )
      : snapshot.dms,
  }));
}

export function handleDmRead(payload: Record<string, unknown>) {
  markDmLocal(String(payload.dmId));
}

export function handleDmTyping(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId);
  const userId = String(payload.userId ?? '');
  const displayName = String(payload.displayName ?? 'Someone');
  const state = store.get();
  if (state.activeDmId !== dmId || !userId) return;
  const before = state.typing[dmId] ?? [];
  const existing = before.filter((entry) => entry.userId !== userId);
  if (payload.stop) {
    if (existing.length === before.length) return;
    store.set({ typing: { ...state.typing, [dmId]: existing } });
    return;
  }
  store.set({
    typing: {
      ...state.typing,
      [dmId]: [...existing, { userId, displayName, until: Date.now() + 6000 }],
    },
  });
}
