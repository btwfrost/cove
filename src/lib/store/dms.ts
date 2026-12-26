import { api } from '../api';
import { mergeDmList, recentDmIds } from '../dmList';
import { showNotice } from '../notify';
import { soundsEnabled } from '../sounds';
import type { DirectMessage, User } from '../types';
import { joinVoice } from '../voice';
import { store } from './core';

export function openDms() {
  store.set({ view: 'dms', mobile: 'channels' });
  void refreshFriends();
  // The cached list is enough for the first paint. A recent answer is reused,
  // so opening the tab does not look like a refresh.
  void refreshDms(false);
}

export function openFriends() {
  store.set({ view: 'friends', activeDmId: null, mobile: 'channels' });
  void refreshFriends();
}

export async function refreshFriends() {
  try {
    const data = await api.friends();
    store.set({ friends: data });
  } catch {
    /* the socket event will retry */
  }
}

let dmsRun: Promise<void> | null = null;
let dmsAt = 0;
const DMS_FRESH_MS = 30_000;

/**
 * Reads the conversation list. Callers share one request, and a recent answer
 * is reused. A fresh answer never drops a conversation the socket just added.
 */
export function refreshDms(force = true): Promise<void> {
  if (!force && Date.now() - dmsAt < DMS_FRESH_MS) return Promise.resolve();
  if (dmsRun) return dmsRun;
  dmsRun = (async () => {
    try {
      const { dms } = await api.dms();
      dmsAt = Date.now();
      const discovered: { dmId: string; from: User }[] = [];
      store.set((state) => {
        // The list carries the server's active call snapshot, so a reload,
        // reconnect or late open still shows a Join card or an incoming ring
        // even when the socket events were missed.
        const nextCalls = { ...state.dmActiveCalls };
        const nextDmCalls = { ...state.dmCalls };
        const at = Date.now();
        for (const entry of dms) {
          if (entry.dm.isGroup) {
            const count = entry.activeCall?.count ?? 0;
            if (count > 0) nextCalls[entry.dm.id] = { count, at };
            else delete nextCalls[entry.dm.id];
            continue;
          }
          if (state.dmCalls[entry.dm.id]) continue;
          const peer = entry.dm.peer;
          // Direct calls ring even on Do Not Disturb; group calls are handled above.
          if (!entry.activeCall?.ringing || !peer) continue;
          nextDmCalls[entry.dm.id] = {
            userId: peer.id,
            displayName: peer.displayName,
            avatarUrl: peer.avatarUrl ?? null,
            avatarColor: peer.avatarColor,
            at,
          };
          discovered.push({ dmId: entry.dm.id, from: peer });
        }
        return {
          dms: mergeDmList(state.dms, dms, recentDmIds()),
          dmActiveCalls: nextCalls,
          dmCalls: nextDmCalls,
        };
      });
      for (const call of discovered) {
        const accept = () => {
          setActiveDm(call.dmId);
          void joinVoice(`dm:${call.dmId}`);
        };
        const decline = () => {
          dismissDmCall(call.dmId);
          bumpMissedCalls();
          void api.declineCall(call.dmId).catch(() => undefined);
        };
        showNotice('Incoming call', `${call.from.displayName} is calling you`, accept, {
          force: true,
          kind: 'call',
          tag: `call:${call.dmId}`,
          ring: soundsEnabled(),
          onAccept: accept,
          onDecline: decline,
        });
      }
    } catch {
      /* the socket event will retry */
    } finally {
      dmsRun = null;
    }
  })();
  return dmsRun;
}

export function setActiveDm(dmId: string) {
  store.set({ view: 'dms', activeDmId: dmId, mobile: 'chat' });
}

/** Clears the unread badge for a thread the user is looking at. */
export function markDmLocal(dmId: string) {
  store.set((state) => ({
    dms: state.dms.map((entry) => (entry.dm.id === dmId ? { ...entry, unread: 0 } : entry)),
  }));
}

export function upsertDmSummary(dm: DirectMessage, unread?: number) {
  store.set((state) => ({
    dms: state.dms.some((entry) => entry.dm.id === dm.id)
      ? state.dms.map((entry) =>
          entry.dm.id === dm.id ? { dm, unread: unread ?? entry.unread } : entry,
        )
      : [{ dm, unread: unread ?? 0 }, ...state.dms],
  }));
}

/** Clears every local trace of conversations that are gone. */
export function dropLocalDms(ids: string[]) {
  if (!ids.length) return;
  const gone = new Set(ids);
  store.set((state) => ({
    dms: state.dms.filter((entry) => !gone.has(entry.dm.id)),
    dmCalls: Object.fromEntries(Object.entries(state.dmCalls).filter(([id]) => !gone.has(id))),
    dmActiveCalls: Object.fromEntries(
      Object.entries(state.dmActiveCalls).filter(([id]) => !gone.has(id)),
    ),
    dmMessages: Object.fromEntries(
      Object.entries(state.dmMessages).filter(([id]) => !gone.has(id)),
    ),
    dmMessagesLoading: Object.fromEntries(
      Object.entries(state.dmMessagesLoading).filter(([id]) => !gone.has(id)),
    ),
    dmMessagesError: Object.fromEntries(
      Object.entries(state.dmMessagesError).filter(([id]) => !gone.has(id)),
    ),
    dmRead: Object.fromEntries(Object.entries(state.dmRead).filter(([id]) => !gone.has(id))),
    typing: Object.fromEntries(Object.entries(state.typing).filter(([id]) => !gone.has(id))),
    activeDmId: state.activeDmId && gone.has(state.activeDmId) ? null : state.activeDmId,
  }));
}

/** Drops group rings and typing labels from people who are no longer members. */
export function pruneGroupDmState(dm: DirectMessage) {
  if (!dm.isGroup) return;
  const memberIds = new Set((dm.members ?? []).map((member) => member.id));
  store.set((state) => {
    const calls = Object.entries(state.dmCalls);
    const keptCalls = calls.filter(([id, call]) => id !== dm.id || memberIds.has(call.userId));
    const callsChanged = keptCalls.length !== calls.length;
    const typers = state.typing[dm.id];
    const keptTypers = typers?.filter((entry) => memberIds.has(entry.userId));
    const typingChanged = Boolean(typers && keptTypers && keptTypers.length !== typers.length);
    if (!callsChanged && !typingChanged) return {};
    return {
      ...(callsChanged ? { dmCalls: Object.fromEntries(keptCalls) } : {}),
      ...(typingChanged && keptTypers
        ? { typing: { ...state.typing, [dm.id]: keptTypers } }
        : {}),
    };
  });
}

/**
 * Removes a newly blocked person from local conversations in one update:
 * a one to one chat goes, a shared group drops them, and a group left with
 * fewer than two people closes. Returns the ids of closed conversations.
 */
export function applyBlockLocally(userId: string): string[] {
  const before = store.get();
  const surviving = before.dms.flatMap((entry) => {
    if (!entry.dm.isGroup) return entry.dm.peer?.id === userId ? [] : [entry];
    const members = entry.dm.members ?? [];
    if (!members.some((member) => member.id === userId)) return [entry];
    const rest = members.filter((member) => member.id !== userId);
    if (rest.length < 2) return [];
    return [{ ...entry, dm: { ...entry.dm, members: rest } }];
  });
  const survivingById = new Map(surviving.map((entry) => [entry.dm.id, entry]));
  const removed = new Set(
    before.dms.map((entry) => entry.dm.id).filter((id) => !survivingById.has(id)),
  );
  store.set((state) => {
    const typing: typeof state.typing = {};
    for (const [id, list] of Object.entries(state.typing)) {
      if (removed.has(id)) continue;
      const entry = survivingById.get(id);
      if (!entry?.dm.isGroup) {
        typing[id] = list;
        continue;
      }
      const memberIds = new Set((entry.dm.members ?? []).map((member) => member.id));
      typing[id] = list.filter((item) => memberIds.has(item.userId));
    }
    return {
      dms: surviving,
      dmCalls: Object.fromEntries(
        Object.entries(state.dmCalls).filter(([id, call]) => {
          if (removed.has(id)) return false;
          const entry = survivingById.get(id);
          if (entry?.dm.isGroup) {
            return Boolean((entry.dm.members ?? []).some((member) => member.id === call.userId));
          }
          return true;
        }),
      ),
      typing,
      dmMessages: Object.fromEntries(
        Object.entries(state.dmMessages).filter(([id]) => !removed.has(id)),
      ),
      dmMessagesLoading: Object.fromEntries(
        Object.entries(state.dmMessagesLoading).filter(([id]) => !removed.has(id)),
      ),
      dmMessagesError: Object.fromEntries(
        Object.entries(state.dmMessagesError).filter(([id]) => !removed.has(id)),
      ),
      dmRead: Object.fromEntries(Object.entries(state.dmRead).filter(([id]) => !removed.has(id))),
      activeDmId: state.activeDmId && removed.has(state.activeDmId) ? null : state.activeDmId,
    };
  });
  return [...removed];
}

export function bumpMissedCalls() {
  store.set((state) => ({ missedVersion: state.missedVersion + 1 }));
}

export function bumpInvites() {
  store.set((state) => ({ invitesVersion: state.invitesVersion + 1 }));
}

export function dismissDmCall(dmId: string) {
  store.set((state) => {
    if (!state.dmCalls[dmId]) return {};
    const next = { ...state.dmCalls };
    delete next[dmId];
    return { dmCalls: next };
  });
}
