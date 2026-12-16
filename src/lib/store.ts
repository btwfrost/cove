import { useRef, useSyncExternalStore } from 'react';
import { mergeDmList, recentDmIds } from './dmList';
import { api } from './api';
import { normalizeServerLayout } from './serverLayout';
import { applyAccountAppearance } from './appearanceSync';
import { markChannelLoaded } from './messageCache';
import type {
  Bootstrap,
  DirectMessage,
  DmSummary,
  Friends,
  Guild,
  Message,
  ModalState,
  ReactionRole,
  PresenceStatus,
  ServerLayout,
  Toast,
  User,
  VoicePeer,
} from './types';

export type View = 'guild' | 'dms' | 'friends';

export type State = {
  phase: 'loading' | 'anon' | 'ready' | 'offline';
  user: User | null;
  guilds: Guild[];
  /** Server folders and order saved to the account; null uses server order. */
  serverLayout: ServerLayout | null;
  readState: Record<string, number>;
  channelMeta: Record<string, number>;
  siteOrigin: string | null;
  supportEmail: string;
  operatorName: string;
  turnstileSiteKey: string;
  /** True when the server can send email codes. */
  emailSignup: boolean;
  /** Newest Windows build the server offers, and the oldest it will sign in. */
  desktopVersion: string;
  desktopMinimum: string;
  downloadUrl: string;
  /** The server saw an old desktop agent, even if the shell cannot name it. */
  desktopOutdated: boolean;
  activeGuildId: string | null;
  activeChannelId: string | null;
  messages: Record<string, Message[]>;
  /** Channels whose first page is on its way, so the list can show a loading state. */
  messagesLoading: Record<string, boolean>;
  /** A failed open read, kept until a retry succeeds. */
  messagesError: Record<string, string>;
  hasMore: Record<string, boolean>;
  /** Whether the open member may write in each channel. Missing means yes. */
  canSend: Record<string, boolean>;
  /** Notice choices: channel wins over server; missing means all. */
  notificationPrefs: { guilds: Record<string, string>; channels: Record<string, string> };
  /** Channels whose write access changed and must be read again. */
  canSendStale: Record<string, boolean>;
  /** Reaction roles in each channel, by the message they hang on. */
  reactionRoles: Record<string, ReactionRole[]>;
  /** Messages this account saved, for the bookmark on each row. */
  savedIds: Record<string, true>;
  presence: Record<string, PresenceStatus>;
  /** When each presence was true. An older answer never overwrites a newer one. */
  presenceAt: Record<string, number>;
  /** When each person was last known to be online, from a server answer. */
  lastSeenAt: Record<string, number>;
  /** Presence that comes from a kept peer answer, so the dot shows "last seen". */
  presenceStale: Record<string, boolean>;
  /** Server time minus browser time, for honest last-seen labels. */
  serverOffset: number;
  voiceRooms: Record<string, VoicePeer[]>;
  typing: Record<string, { userId: string; displayName: string; until: number }[]>;
  view: View;
  friends: Friends | null;
  dms: DmSummary[];
  activeDmId: string | null;
  dmMessages: Record<string, Message[]>;
  /** Conversations whose first page is on its way. */
  dmMessagesLoading: Record<string, boolean>;
  dmRead: Record<string, number>;
  /** Live one to one calls: dm id to the person calling. */
  dmCalls: Record<
    string,
    { userId: string; displayName: string; avatarUrl?: string | null; avatarColor: string; at: number }
  >;
  /** Group calls that have at least one person in the room. */
  dmActiveCalls: Record<string, { count: number; at: number }>;
  /** Bumped when this person's missed-call list changes. */
  missedVersion: number;
  /** Bumped when a group invitation arrives. */
  invitesVersion: number;
  voice: {
    channelId: string | null;
    connecting: boolean;
    muted: boolean;
    deafened: boolean;
    peers: VoicePeer[];
    speaking: Record<string, boolean>;
    error: string | null;
    /** When the server put this client in the room, for the call timer. */
    connectedAt: number | null;
  };
  toasts: Toast[];
  modal: ModalState;
  socketState: 'connecting' | 'open' | 'closed';
  ping: number | null;
  mobile: 'channels' | 'chat' | 'members';
};

export const initialState: State = {
  phase: 'loading',
  user: null,
  guilds: [],
  serverLayout: null,
  readState: {},
  channelMeta: {},
  siteOrigin: null,
  supportEmail: 'support@covevoice.com',
  operatorName: 'the operator',
  turnstileSiteKey: '',
  emailSignup: false,
  desktopVersion: '',
  desktopMinimum: '1.0.11',
  downloadUrl: '/download/windows',
  desktopOutdated: false,
  activeGuildId: null,
  activeChannelId: null,
  messages: {},
  messagesLoading: {},
  messagesError: {},
  hasMore: {},
      canSend: {},
    canSendStale: {},
    notificationPrefs: { guilds: {}, channels: {} },
  reactionRoles: {},
  savedIds: {},
  presence: {},
  presenceAt: {},
  lastSeenAt: {},
  presenceStale: {},
  serverOffset: 0,
  voiceRooms: {},
  typing: {},
  view: 'guild',
  friends: null,
  dms: [],
  activeDmId: null,
  dmMessages: {},
  dmMessagesLoading: {},
  dmRead: {},
  dmCalls: {},
  dmActiveCalls: {},
  missedVersion: 0,
  invitesVersion: 0,
  voice: {
    channelId: null,
    connecting: false,
    muted: false,
    deafened: false,
    peers: [],
    speaking: {},
    error: null,
    connectedAt: null,
  },
  toasts: [],
  modal: { kind: 'none' },
  socketState: 'connecting',
  ping: null,
  mobile: 'channels',
};

type Listener = () => void;

function createStore() {
  let state: State = initialState;
  const listeners = new Set<Listener>();

  return {
    get: () => state,
    set(patch: Partial<State> | ((current: State) => Partial<State>)) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
      for (const listener of listeners) listener();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const store = createStore();

export function useApp<T>(selector: (state: State) => T): T {
  // The value is cached per state object: selectors that build a fresh array
  // (for example `?? []`) would otherwise make React re-render forever.
  const cache = useRef<{ state: State | null; value: T }>({ state: null, value: undefined as T });

  const getSnapshot = () => {
    const current = store.get();
    if (cache.current.state === current) return cache.current.value;
    const value = selector(current);
    cache.current = { state: current, value };
    return value;
  };

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

/* ------------------------------------------------------------------ helpers */

export function guildById(state: State, id: string | null) {
  if (!id) return null;
  return state.guilds.find((guild) => guild.id === id) ?? null;
}

export function channelById(state: State, id: string | null) {
  if (!id) return null;
  for (const guild of state.guilds) {
    const channel = guild.channels.find((c) => c.id === id);
    if (channel) return { channel, guild };
  }
  return null;
}

export function memberById(state: State, guildId: string | null, userId: string) {
  const guild = guildById(state, guildId);
  if (!guild) return null;
  return guild.members.find((member) => member.id === userId) ?? null;
}

export function presenceOf(state: State, userId: string): PresenceStatus {
  return state.presence[userId] ?? 'offline';
}

export function unreadCount(state: State, channelId: string) {
  const messages = state.messages[channelId];
  const lastRead = state.readState[channelId] ?? 0;
  if (messages && messages.length) {
    return messages.filter((message) => message.createdAt > lastRead).length;
  }
  const newest = state.channelMeta[channelId] ?? 0;
  return newest > lastRead ? 1 : 0;
}

export type UnreadChannelRow = {
  channelId: string;
  channelName: string;
  guildId: string;
  guildName: string;
  count: number;
  at: number;
};

/** Text channels with something new, newest first. The open channel is left out. */
export function unreadChannelRows(state: State): UnreadChannelRow[] {
  const rows: UnreadChannelRow[] = [];
  for (const guild of state.guilds) {
    for (const channel of guild.channels) {
      if (channel.type !== 'text' || channel.id === state.activeChannelId) continue;
      const count = unreadCount(state, channel.id);
      if (count === 0) continue;
      const list = state.messages[channel.id];
      const newest = list?.length
        ? list[list.length - 1].createdAt
        : state.channelMeta[channel.id] ?? 0;
      rows.push({
        channelId: channel.id,
        channelName: channel.name,
        guildId: guild.id,
        guildName: guild.name,
        count,
        at: newest,
      });
    }
  }
  return rows.sort((a, b) => b.at - a.at);
}

export function applyBootstrap(data: Bootstrap) {
  // The status column is a preference, not presence. Taking it for every
  // member made people look online after a reload until an event corrected it.
  // Only the own status is known from here; the socket snapshot names who else
  // is online, and a missing person reads as offline.
  const known = store.get();
  const presence: Record<string, PresenceStatus> = {
    ...known.presence,
    [data.user.id]: data.user.status,
  };
  // A bot is always shown as online. It has no browser session to keep a
  // presence socket open, and its owner expects to see it in the server.
  for (const guild of data.guilds) {
    for (const member of guild.members) if (member.isBot) presence[member.id] = 'online';
  }
  // Only a server answer carries a time. The browser clock never stamps a
  // presence, so a clock that is ahead cannot reject a real answer.
  const presenceAt: Record<string, number> = { ...known.presenceAt };
  // Last seen is stored, so it survives a reload even when the person is not
  // online now and no peer answer holds their old time.
  const lastSeenAt: Record<string, number> = { ...known.lastSeenAt };
  for (const guild of data.guilds) {
    for (const member of guild.members) {
      if (typeof member.lastSeenAt === 'number') lastSeenAt[member.id] = member.lastSeenAt;
    }
  }
  // The first page of the channel the app opens travels with the sign-in
  // payload. Keep it ready before the first render, so the chat does not wait
  // for a second request. It marks nothing read; opening the channel does that.
  const initial = data.initialMessages ?? null;
  if (initial) markChannelLoaded(initial.channelId);
  const canSendStale = { ...known.canSendStale };
  if (initial) delete canSendStale[initial.channelId];
  // The server is the source of truth for appearance and server folders, so a
  // choice made on the web app reaches the Windows app and a phone.
  applyAccountAppearance(data.appearance);
  store.set({
    phase: 'ready',
    user: data.user,
    guilds: data.guilds,
    serverLayout: data.serverLayout ?? null,
    readState: data.readState,
    channelMeta: data.channelMeta ?? {},
    messages: initial
      ? { ...known.messages, [initial.channelId]: initial.messages }
      : known.messages,
    hasMore: initial
      ? { ...known.hasMore, [initial.channelId]: initial.hasMore }
      : known.hasMore,
    canSend: initial
      ? { ...known.canSend, [initial.channelId]: initial.canSend !== false }
      : known.canSend,
    canSendStale,
    notificationPrefs: data.notificationPrefs ?? { guilds: {}, channels: {} },
    savedIds: Object.fromEntries((data.savedIds ?? []).map((id) => [id, true] as const)),
    siteOrigin: data.siteOrigin ?? null,
    presence,
    presenceAt,
    lastSeenAt,
  });
  applyAccent(data.user.accent);
}

/** Mix two colours, channel by channel, for the accent's light and dark shades. */
function mixColor(from: number[], to: number[], amount: number): string {
  return from
    .map((value, index) => Math.round(value + (to[index] - value) * amount))
    .join(' ');
}

function accentShades(accent: string): Record<string, string> {
  const rgb = [1, 3, 5].map((at) => parseInt(accent.slice(at, at + 2), 16));
  const white = [255, 255, 255];
  const black = [0, 0, 0];
  return {
    '--tide-100': mixColor(rgb, white, 0.72),
    '--tide-200': mixColor(rgb, white, 0.5),
    '--tide-300': mixColor(rgb, white, 0.25),
    '--tide-400': rgb.join(' '),
    '--tide-500': mixColor(rgb, black, 0.14),
    '--tide-600': mixColor(rgb, black, 0.3),
  };
}

const TIDE_SHADES = ['--tide-100', '--tide-200', '--tide-300', '--tide-400', '--tide-500', '--tide-600'];

/** Paints the chosen accent as a CSS variable; without one, the theme sets it. */
export function applyAccent(accent?: string | null) {
  const root = document.documentElement;
  const body = document.body;
  if (accent && /^#[0-9a-f]{6}$/i.test(accent)) {
    root.style.setProperty('--accent', accent);
    for (const [name, value] of Object.entries(accentShades(accent))) {
      root.style.setProperty(name, value);
    }
    if (body) body.dataset.coveAccent = 'custom';
  } else {
    root.style.removeProperty('--accent');
    for (const name of TIDE_SHADES) root.style.removeProperty(name);
    if (body) delete body.dataset.coveAccent;
  }
}

export const ACCENTS = [
  '#5865f2',
  '#7c9cff',
  '#f7a3ff',
  '#ffb86b',
  '#ff7a8a',
  '#9fe870',
  '#8cd9ff',
  '#c6a4ff',
  '#8fc8ff',
  '#62ffd0',
  '#ffb27d',
  '#38d9ff',
  '#ff9a5c',
  '#8ee06a',
  '#ff77d1',
  '#cbd5e1',
  '#9ed8ff',
];

/** True when a server or channel asked for no notice and no sound. */
export function noticeMuted(guildId: string | null, channelId: string) {
  const prefs = store.get().notificationPrefs;
  const level = prefs.channels[channelId] ?? (guildId ? prefs.guilds[guildId] : undefined) ?? 'all';
  return level === 'none';
}

export function incomingRequests(state: State) {
  return state.friends?.incoming.length ?? 0;
}

export function dmUnread(state: State) {
  return state.dms.reduce((total, entry) => total + Math.max(0, entry.unread), 0);
}

export function dmById(state: State, id: string | null) {
  if (!id) return null;
  return state.dms.find((entry) => entry.dm.id === id)?.dm ?? null;
}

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

export function openGuild(guildId: string) {
  store.set({ view: 'guild', activeDmId: null });
  setActiveGuild(guildId);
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
      store.set((state) => {
        // The list carries the server's active group-call snapshot, so a
        // reload, reconnect or late open still shows the Join card.
        const nextCalls = { ...state.dmActiveCalls };
        const at = Date.now();
        for (const entry of dms) {
          if (!entry.dm.isGroup) continue;
          const count = entry.activeCall?.count ?? 0;
          if (count > 0) nextCalls[entry.dm.id] = { count, at };
          else delete nextCalls[entry.dm.id];
        }
        return {
          dms: mergeDmList(state.dms, dms, recentDmIds()),
          dmActiveCalls: nextCalls,
        };
      });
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

/** Keeps the bookmark on a row in step with the server answer. */
export function setSavedLocal(messageId: string, saved: boolean) {
  store.set((state) => {
    const next = { ...state.savedIds };
    if (saved) next[messageId] = true;
    else delete next[messageId];
    return { savedIds: next };
  });
}

export function isSavedLocal(messageId: string) {
  return Boolean(store.get().savedIds[messageId]);
}

export function toast(text: string, tone: Toast['tone'] = 'info') {
  // A busy moment can make the same call fail three times at once. One note is
  // enough; the second and third would only cover the screen.
  const shown = store.get().toasts;
  if (shown.some((one) => one.text === text)) return;
  const item: Toast = { id: crypto.randomUUID(), text, tone };
  store.set((state) => ({ toasts: [...state.toasts, item] }));
  setTimeout(() => {
    store.set((state) => ({ toasts: state.toasts.filter((t) => t.id !== item.id) }));
  }, 4200);
}

export function openModal(modal: ModalState) {
  store.set({ modal });
}

export function closeModal() {
  store.set({ modal: { kind: 'none' } });
}

let layoutSaving = false;
let layoutPending: ServerLayout | null = null;

async function flushServerLayout() {
  if (layoutSaving) return;
  layoutSaving = true;
  try {
    while (layoutPending) {
      const target = layoutPending;
      layoutPending = null;
      try {
        await api.saveServerLayout(target);
      } catch (error) {
        toast(
          error instanceof Error ? error.message : 'Could not save your server layout.',
          'error',
        );
      }
    }
  } finally {
    layoutSaving = false;
  }
}

/** Save the rail order and folders at once; one request runs at a time. */
export function updateServerLayout(layout: ServerLayout) {
  const next = normalizeServerLayout(layout, store.get().guilds);
  store.set({ serverLayout: next });
  layoutPending = next;
  void flushServerLayout();
}

export function setActiveChannel(guildId: string, channelId: string) {
  store.set({
    view: 'guild',
    activeGuildId: guildId,
    activeChannelId: channelId,
    activeDmId: null,
    mobile: 'chat',
  });
}

export function setActiveGuild(guildId: string) {
  const state = store.get();
  const guild = state.guilds.find((g) => g.id === guildId);
  if (!guild) return;
  const current = guild.channels.find((c) => c.id === state.activeChannelId);
  const text = current && current.type === 'text' ? current : guild.channels.find((c) => c.type === 'text');
  store.set({
    view: 'guild',
    activeGuildId: guildId,
    activeChannelId: text ? text.id : state.activeChannelId,
  });
}
