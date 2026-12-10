import { useRef, useSyncExternalStore } from 'react';
import type {
  Bootstrap,
  Guild,
  Message,
  ModalState,
  PresenceStatus,
  Toast,
  User,
  VoicePeer,
} from './types';

export type State = {
  phase: 'loading' | 'anon' | 'ready';
  user: User | null;
  guilds: Guild[];
  readState: Record<string, number>;
  channelMeta: Record<string, number>;
  siteOrigin: string | null;
  turnstileSiteKey: string;
  activeGuildId: string | null;
  activeChannelId: string | null;
  messages: Record<string, Message[]>;
  hasMore: Record<string, boolean>;
  presence: Record<string, PresenceStatus>;
  voiceRooms: Record<string, VoicePeer[]>;
  typing: Record<string, { userId: string; displayName: string; until: number }[]>;
  voice: {
    channelId: string | null;
    connecting: boolean;
    muted: boolean;
    deafened: boolean;
    peers: VoicePeer[];
    speaking: Record<string, boolean>;
    error: string | null;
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
  readState: {},
  channelMeta: {},
  siteOrigin: null,
  turnstileSiteKey: '',
  activeGuildId: null,
  activeChannelId: null,
  messages: {},
  hasMore: {},
  presence: {},
  voiceRooms: {},
  typing: {},
  voice: {
    channelId: null,
    connecting: false,
    muted: false,
    deafened: false,
    peers: [],
    speaking: {},
    error: null,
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

export function applyBootstrap(data: Bootstrap) {
  const presence: Record<string, PresenceStatus> = {};
  for (const guild of data.guilds) {
    for (const member of guild.members) presence[member.id] = member.status;
  }
  presence[data.user.id] = data.user.status;
  store.set({
    phase: 'ready',
    user: data.user,
    guilds: data.guilds,
    readState: data.readState,
    channelMeta: data.channelMeta ?? {},
    siteOrigin: data.siteOrigin ?? null,
    presence,
  });
}

export function toast(text: string, tone: Toast['tone'] = 'info') {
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

export function setActiveChannel(guildId: string, channelId: string) {
  store.set({ activeGuildId: guildId, activeChannelId: channelId, mobile: 'chat' });
  void import('./chat').then((mod) => mod.loadMessages(channelId));
}

export function setActiveGuild(guildId: string) {
  const state = store.get();
  const guild = state.guilds.find((g) => g.id === guildId);
  if (!guild) return;
  const current = guild.channels.find((c) => c.id === state.activeChannelId);
  const text = current && current.type === 'text' ? current : guild.channels.find((c) => c.type === 'text');
  store.set({
    activeGuildId: guildId,
    activeChannelId: text ? text.id : state.activeChannelId,
  });
  if (text) void import('./chat').then((mod) => mod.loadMessages(text.id));
}
