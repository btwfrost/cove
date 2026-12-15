import { api } from './api';
import { markRecentDm, touchDmList } from './dmList';
import { playSound } from './sounds';
import { short, showNotice } from './notify';
import {
  applyBootstrap,
  bumpInvites,
  bumpMissedCalls,
  dismissDmCall,
  dropLocalDms,
  markDmLocal,
  noticeMuted,
  pruneGroupDmState,
  refreshDms,
  setActiveChannel,
  setActiveDm,
  refreshFriends,
  store,
  toast,
} from './store';
import { roleEventTouchesMe } from './roleEvent';
import {
  markChannelAccessStale,
  markDmRead,
  refreshChannelAccess,
  replaceDmMessage,
  replaceMessage,
  removeGuild,
  removeMessage,
  setPresence,
  upsertGuild,
} from './chat';
import {
  handleSignal,
  initVoice,
  joinVoice,
  leaveVoice,
  onRemoteJoined,
  onRemoteLeft,
  onServerJoined,
  voiceChannelId,
  voiceRoomEpoch,
} from './voice';
import type {
  Bootstrap,
  Channel,
  DirectMessage,
  Guild,
  GuildMember,
  Message,
  User,
  VoicePeer,
} from './types';

let socket: WebSocket | null = null;
let attempts = 0;
let started = false;
let timer: number | null = null;
let pingTimer: number | null = null;
let pingSentAt = 0;
// A socket can close for a second during a Wi-Fi handover. Remember the room
// briefly so the call comes back by itself instead of leaving the user in a
// silent screen with a "reconnect" button.
let interruptedVoice: { channelId: string; at: number; epoch: number } | null = null;

export function send(payload: Record<string, unknown>) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function url() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}/ws`;
}

async function resync() {
  try {
    const data: Bootstrap = await api.bootstrap();
    applyBootstrap(data);
    const active = store.get().activeChannelId;
    if (active) {
      const { loadMessages } = await import('./chat');
      await loadMessages(active, true);
    }
  } catch {
    /* the next socket open retries */
  }
}

/** Tries at once instead of waiting for the backoff timer. */
function reconnectNow() {
  if (!started) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (timer) {
    window.clearTimeout(timer);
    timer = null;
  }
  attempts = 0;
  connect();
}

export function startSocket() {
  if (started) return;
  started = true;
  initVoice(send);
  // A tab that wakes up, or a network that comes back, should not wait for the
  // backoff timer to finish.
  window.addEventListener('online', reconnectNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnectNow();
  });
  connect();
}

export function stopSocket() {
  started = false;
  interruptedVoice = null;
  if (timer) window.clearTimeout(timer);
  timer = null;
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  leaveVoice(false);
}

function connect() {
  if (!started) return;
  store.set({ socketState: 'connecting' });
  socket = new WebSocket(url());

  socket.onopen = () => {
    const wasOffline = attempts > 0;
    attempts = 0;
    store.set({ socketState: 'open' });
    const user = store.get().user;
    if (user) send({ type: 'status', status: user.status });
    if (wasOffline) {
      if (
        interruptedVoice &&
        Date.now() - interruptedVoice.at < 15_000 &&
        interruptedVoice.epoch === voiceRoomEpoch() &&
        !voiceChannelId()
      ) {
        const room = interruptedVoice.channelId;
        interruptedVoice = null;
        void joinVoice(room);
      } else {
        interruptedVoice = null;
      }
      void resync();
    }
    if (pingTimer) window.clearInterval(pingTimer);
    pingTimer = window.setInterval(() => {
      pingSentAt = performance.now();
      send({ type: 'ping' });
    }, 8000);
  };

  socket.onmessage = (event) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    dispatch(parsed as Record<string, unknown>);
  };

  socket.onclose = (event) => {
    store.set({ socketState: 'closed', ping: null });
    if (pingTimer) window.clearInterval(pingTimer);
    pingTimer = null;
    // A password recovery closes the old socket with this private code. Do not
    // reconnect with the deleted cookie: show the sign-in screen instead.
    if (event.code === 4401) {
      stopSocket();
      store.set({ phase: 'anon' });
      return;
    }
    if (!started) return;
    const room = voiceChannelId();
    // The server already removed us from the room. Keep the log quiet and
    // rejoin after the socket returns; 15 seconds is long enough for a normal
    // network handover and short enough not to rejoin a call that ended.
    leaveVoice(false, true);
    if (room) {
      interruptedVoice = { channelId: room, at: Date.now(), epoch: voiceRoomEpoch() };
    }
    attempts += 1;
    const delay = Math.min(1000 * 2 ** Math.min(attempts, 5), 15_000);
    timer = window.setTimeout(connect, delay);
  };

  socket.onerror = () => {
    /* handled by onclose */
  };
}

function dispatch(payload: Record<string, unknown>) {
  const type = String(payload.type ?? '');
  switch (type) {
    case 'pong': {
      if (pingSentAt) store.set({ ping: Math.round(performance.now() - pingSentAt) });
      return;
    }

    case 'ready': {
      // The server clock lets a last-seen label ignore a wrong browser clock.
      if (Number(payload.now) > 0) store.set({ serverOffset: Number(payload.now) - Date.now() });
      const presences =
        (payload.presences as { userId: string; status: string; at?: number; stale?: boolean }[]) ?? [];
      for (const entry of presences) {
        if (entry.status !== 'offline')
          setPresence(
            entry.userId,
            entry.status,
            Number(entry.at) || Date.now(),
            Boolean(entry.stale),
          );
      }
      const rooms: Record<string, VoicePeer[]> = {};
      for (const entry of (payload.voice as { channelId: string; userId: string; muted: boolean; deafened: boolean }[]) ?? []) {
        rooms[entry.channelId] = [
          ...(rooms[entry.channelId] ?? []),
          { userId: entry.userId, muted: entry.muted, deafened: entry.deafened },
        ];
      }
      store.set({ voiceRooms: rooms });
      // Re-read the DM list on every ready frame. A reconnect can miss call,
      // missed-call and invitation events, and the list carries the current
      // open group-call snapshot.
      void refreshDms();
      return;
    }

    case 'ready:regions': {
      // Arrives after the first frame. It adds people and voice seats from
      // other regions without removing anything that is already here.
      if (Number(payload.now) > 0) store.set({ serverOffset: Number(payload.now) - Date.now() });
      const presences =
        (payload.presences as { userId: string; status: string; at?: number; stale?: boolean }[]) ?? [];
      for (const entry of presences) {
        if (entry.status !== 'offline')
          setPresence(
            entry.userId,
            entry.status,
            Number(entry.at) || Date.now(),
            Boolean(entry.stale),
          );
      }
      const entries =
        (payload.voice as { channelId: string; userId: string; muted: boolean; deafened: boolean }[]) ?? [];
      if (entries.length === 0) return;
      store.set((state) => {
        const voiceRooms = { ...state.voiceRooms };
        for (const entry of entries) {
          const room = voiceRooms[entry.channelId] ?? [];
          if (room.some((person) => person.userId === entry.userId)) continue;
          voiceRooms[entry.channelId] = [
            ...room,
            { userId: entry.userId, muted: entry.muted, deafened: entry.deafened },
          ];
        }
        return { voiceRooms };
      });
      return;
    }

    case 'presence': {
      setPresence(
        String(payload.userId),
        String(payload.status),
        Number(payload.at) || Date.now(),
      );
      return;
    }

    case 'user:update': {
      const user = payload.user as User;
      store.set((state) => ({
        user:
          state.user?.id === user.id
            ? { ...state.user, ...user, email: state.user.email, emailVerified: state.user.emailVerified, pendingEmail: state.user.pendingEmail }
            : state.user,
        guilds: state.guilds.map((guild) => ({
          ...guild,
          members: guild.members.map((member) =>
            member.id === user.id ? { ...member, ...user, role: member.role } : member,
          ),
        })),
        friends: state.friends
          ? {
              friends: state.friends.friends.map((one) =>
                one.id === user.id ? { ...one, ...user } : one,
              ),
              incoming: state.friends.incoming.map((one) =>
                one.user.id === user.id ? { ...one, user: { ...one.user, ...user } } : one,
              ),
              outgoing: state.friends.outgoing.map((one) =>
                one.user.id === user.id ? { ...one, user: { ...one.user, ...user } } : one,
              ),
            }
          : null,
        dms: state.dms.map((entry) => {
          if (!entry.dm.isGroup && entry.dm.peer?.id === user.id) {
            return { ...entry, dm: { ...entry.dm, peer: { ...entry.dm.peer, ...user } } };
          }
          if (entry.dm.isGroup && entry.dm.members?.some((member) => member.id === user.id)) {
            return {
              ...entry,
              dm: {
                ...entry.dm,
                members: entry.dm.members.map((member) =>
                  member.id === user.id ? { ...member, ...user } : member,
                ),
              },
            };
          }
          return entry;
        }),
      }));
      return;
    }

    case 'typing': {
      const channelId = String(payload.channelId);
      const userId = String(payload.userId);
      const displayName = String(payload.displayName ?? 'Someone');
      const state = store.get();
      if (state.activeChannelId !== channelId) return;
      const existing = (state.typing[channelId] ?? []).filter((entry) => entry.userId !== userId);
      store.set({
        typing: {
          ...state.typing,
          [channelId]: [...existing, { userId, displayName, until: Date.now() + 6000 }],
        },
      });
      return;
    }

    case 'message:create': {
      const message = payload.message as Message;
      const author = payload.author as User | undefined;
      const state = store.get();
      const list = state.messages[message.channelId];
      const channelMeta = {
        ...state.channelMeta,
        [message.channelId]: Math.max(state.channelMeta[message.channelId] ?? 0, message.createdAt),
      };
      if (list?.some((m) => m.id === message.id)) {
        replaceMessage(message);
        store.set({ channelMeta });
        return;
      }
      // Notify for a channel that was never opened too. The message list is
      // loaded later, but the mention and its sound must not wait for that.
      if (author && author.id !== state.user?.id) {
        const handle = state.user?.username.toLowerCase() ?? '';
        const mentioned = handle ? message.content.toLowerCase().includes(`@${handle}`) : false;
        const watching = !document.hidden && state.activeChannelId === message.channelId;
        // A mention in a thread needs a notice even when the channel is open:
        // the thread panel may be closed over that same channel.
        const inThread = Boolean(message.replyTo);
        const place = state.guilds
          .map((guild) => ({ guild, channel: guild.channels.find((one) => one.id === message.channelId) }))
          .find((entry) => entry.channel);
        // A person who set this server or channel to "none" hears and sees
        // nothing here. The unread count still works.
        const silenced = place ? noticeMuted(place.guild.id, message.channelId) : false;
        if (!silenced) {
          if (mentioned) playSound('mention');
          else if (!watching) playSound('message');
        }
        if (!silenced && mentioned && (!watching || inThread)) {
          if (place?.channel) {
            showNotice(
              inThread ? `#${place.channel.name} thread` : `#${place.channel.name}`,
              `${author.displayName}: ${short(message.content)}`,
              () => {
                setActiveChannel(place.guild.id, message.channelId);
                if (message.replyTo) {
                  // The thread is local to the chat pane, so ask it to open after
                  // the channel has rendered. Without this a thread mention
                  // lands in the main channel and the reply is easy to miss.
                  window.setTimeout(() => {
                    window.dispatchEvent(
                      new CustomEvent('cove:open-thread', {
                        detail: { channelId: message.channelId, messageId: message.replyTo?.id },
                      }),
                    );
                  }, 150);
                }
              },
            );
          }
        }
      }
      if (!list) {
        store.set({ channelMeta });
        return;
      }
      replaceMessage(message);
      store.set((snapshot) => ({
        channelMeta,
        typing: {
          ...snapshot.typing,
          [message.channelId]: (snapshot.typing[message.channelId] ?? []).filter(
            (entry) => entry.userId !== message.authorId,
          ),
        },
      }));
      if (author && state.activeChannelId === message.channelId) {
        const read = store.get().readState[message.channelId] ?? 0;
        const own = state.user?.id === message.authorId;
        if (read < message.createdAt && (own || document.hasFocus())) {
          store.set((snapshot) => ({
            readState: { ...snapshot.readState, [message.channelId]: message.createdAt },
          }));
          void api.markRead(message.channelId, message.createdAt).catch(() => undefined);
        }
      }
      return;
    }

    case 'message:update': {
      replaceMessage(payload.message as Message);
      return;
    }

    case 'message:pin': {
      const channelId = String(payload.channelId);
      const messageId = String(payload.messageId);
      const pinned = Boolean(payload.pinned);
      store.set((state) => {
        const list = state.messages[channelId];
        if (!list) return {};
        return {
          messages: {
            ...state.messages,
            [channelId]: list.map((message) =>
              message.id === messageId ? { ...message, pinned } : message,
            ),
          },
        };
      });
      window.dispatchEvent(new CustomEvent('cove:pins-changed', { detail: { channelId } }));
      return;
    }

    case 'message:delete': {
      const channelId = String(payload.channelId);
      removeMessage(channelId, String(payload.messageId));
      window.dispatchEvent(new CustomEvent('cove:pins-changed', { detail: { channelId } }));
      if (payload.latestAt !== undefined) {
        const latestAt = Number(payload.latestAt) || 0;
        // The fallback count reads this time, so a closed channel stops
        // showing an unread mark for a message that no longer exists.
        store.set((state) => ({
          channelMeta: { ...state.channelMeta, [channelId]: latestAt },
        }));
      }
      return;
    }

    case 'guild:update':
    case 'guild:join': {
      const guild = payload.guild as Guild | undefined;
      if (!guild) {
        // The server sends only the id now, so each member loads their own view.
        const guildId = String(payload.guildId ?? '');
        if (guildId) void refreshGuild(guildId);
        return;
      }
      if (payload.type === 'guild:join') {
        void resync();
        toast(`You joined ${guild.name}.`, 'success');
        return;
      }
      store.set((state) => ({
        guilds: state.guilds.map((g) => (g.id === guild.id ? { ...guild, role: g.role } : g)),
      }));
      return;
    }

    case 'guild:members':
    case 'guild:removed':
    case 'guild:delete': {
      const guildId = String(payload.guildId);
      const state = store.get();
      if (payload.type === 'guild:members' && state.guilds.some((g) => g.id === guildId)) {
        // Only a role change can alter write access. A join, kick or ban does
        // not, so it must not cost an access read. A role edit with no user id
        // affects everyone; a user id affects only that person.
        if (roleEventTouchesMe(payload, state.user?.id)) {
          const guild = state.guilds.find((g) => g.id === guildId);
          const channelIds = guild?.channels.map((channel) => channel.id) ?? [];
          markChannelAccessStale(channelIds);
          if (state.activeChannelId && channelIds.includes(state.activeChannelId)) {
            void refreshChannelAccess(state.activeChannelId);
          }
        }
        void refreshGuild(guildId);
        return;
      }
      if (payload.type === 'guild:delete' || payload.type === 'guild:removed') {
        removeGuild(guildId);
        if (payload.type === 'guild:delete') toast('That server was deleted.', 'info');
      }
      return;
    }

    case 'channel:create': {
      const guildId = String(payload.guildId);
      const channel = payload.channel as Channel;
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId ? { ...guild, channels: [...guild.channels, channel] } : guild,
        ),
      }));
      return;
    }

    case 'channel:update': {
      const guildId = String(payload.guildId);
      const channel = payload.channel as Channel | undefined;
      if (!channel) {
        // Thin event: reload the guild so a channel hidden from this member
        // disappears instead of keeping an old name.
        if (guildId) void refreshGuild(guildId);
        return;
      }
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? { ...guild, channels: guild.channels.map((c) => (c.id === channel.id ? channel : c)) }
            : guild,
        ),
      }));
      return;
    }

    case 'channel:permissions': {
      // The override may have changed this member's write access while the
      // channel was already cached. Read the one flag, then the sidebar.
      void refreshChannelAccess(String(payload.channelId ?? ''));
      void api
        .bootstrap()
        .then((data) => applyBootstrap(data))
        .catch(() => undefined);
      return;
    }

    case 'guild:emojis': {
      // A name was added or removed. Read only the emoji list: a full
      // bootstrap for every member would be heavy in a large server.
      const guildId = String(payload.guildId ?? '');
      if (!store.get().guilds.some((guild) => guild.id === guildId)) return;
      void api
        .guildEmojis(guildId)
        .then(({ emojis }) => {
          store.set((state) => ({
            guilds: state.guilds.map((guild) =>
              guild.id === guildId
                ? {
                    ...guild,
                    emojis: emojis.map(({ id, name, url }) => ({ id, name, url })),
                  }
                : guild,
            ),
          }));
        })
        .catch(() => undefined);
      return;
    }

    case 'guild:layout': {
      // The channel folders changed: fetch the guild again so the sidebar
      // matches the server without a reload.
      void api
        .bootstrap()
        .then((data) => applyBootstrap(data))
        .catch(() => undefined);
      return;
    }

    case 'channel:delete': {
      const guildId = String(payload.guildId);
      const channelId = String(payload.channelId);
      const state = store.get();
      leaveChannelVoice(channelId);
      store.set({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? { ...guild, channels: guild.channels.filter((c) => c.id !== channelId) }
            : guild,
        ),
      });
      if (state.activeChannelId === channelId) {
        const guild = state.guilds.find((g) => g.id === guildId);
        const next = guild?.channels.find((c) => c.type === 'text' && c.id !== channelId);
        if (next) {
          store.set({ activeChannelId: next.id });
          void import('./chat').then((mod) => mod.loadMessages(next.id));
        } else {
          store.set({ activeChannelId: null });
        }
      }
      return;
    }

    case 'voice:join': {
      const channelId = String(payload.channelId);
      const userId = String(payload.userId);
      const muted = Boolean(payload.muted);
      const deafened = Boolean(payload.deafened);
      store.set((state) => {
        const room = (state.voiceRooms[channelId] ?? []).filter((p) => p.userId !== userId);
        return {
          voiceRooms: { ...state.voiceRooms, [channelId]: [...room, { userId, muted, deafened }] },
        };
      });
      if (store.get().voice.channelId === channelId) {
        onRemoteJoined(userId);
        if (store.get().user?.id !== userId) playSound('join');
      }
      return;
    }

    case 'voice:leave': {
      const channelId = String(payload.channelId);
      const userId = String(payload.userId);
      const mine = store.get();
      if (mine.user?.id === userId && mine.voice.channelId === channelId) {
        // A moderator removed us. Leave the call locally too, so the
        // microphone stops and the call screen does not stay open.
        leaveVoice(false);
        toast('A moderator removed you from the call.', 'error');
        return;
      }
      store.set((state) => ({
        voiceRooms: {
          ...state.voiceRooms,
          [channelId]: (state.voiceRooms[channelId] ?? []).filter((p) => p.userId !== userId),
        },
      }));
      if (mine.voice.channelId === channelId) playSound('leave');
      onRemoteLeft(userId);
      return;
    }

    case 'voice:state': {
      const channelId = String(payload.channelId);
      const userId = String(payload.userId);
      store.set((state) => ({
        voiceRooms: {
          ...state.voiceRooms,
          [channelId]: (state.voiceRooms[channelId] ?? []).map((p) =>
            p.userId === userId
              ? {
                  ...p,
                  muted: typeof payload.muted === 'boolean' ? payload.muted : p.muted,
                  deafened: typeof payload.deafened === 'boolean' ? payload.deafened : p.deafened,
                }
              : p,
          ),
        },
      }));
      return;
    }

    case 'voice:joined': {
      const peers = (payload.peers as string[]) ?? [];
      onServerJoined(peers);
      playSound('join');
      return;
    }

    case 'dm:call': {
      const dmId = String(payload.dmId ?? '');
      const from = payload.from as User | undefined;
      if (!dmId || !from?.id) return;
      const state = store.get();
      if (state.voice.channelId === `dm:${dmId}` || state.user?.id === from.id) return;
      // Do Not Disturb shows the open call card but never rings.
      if (state.user?.status === 'dnd') return;
      store.set((snapshot) => ({
        dmCalls: {
          ...snapshot.dmCalls,
          [dmId]: {
            userId: from.id,
            displayName: from.displayName,
            avatarUrl: from.avatarUrl ?? null,
            avatarColor: from.avatarColor,
            at: Number(payload.at) || Date.now(),
          },
        },
      }));
      if (state.activeDmId !== dmId) {
        toast(`${from.displayName} is calling.`, 'info');
      }
      showNotice('Incoming call', `${from.displayName} is calling you`, () => setActiveDm(dmId));
      playSound('mention');
      return;
    }

    case 'security:alert': {
      const device = String(payload.device ?? 'a new device');
      toast(`New sign-in: ${device}.`, 'info');
      return;
    }

    case 'dm:missed': {
      const missed = payload.missed as { caller?: { displayName?: string } } | undefined;
      bumpMissedCalls();
      if (store.get().user?.status !== 'dnd' && missed?.caller?.displayName) {
        toast(`Missed group call from ${missed.caller.displayName}.`, 'info');
      }
      return;
    }

    case 'dm:call-active': {
      const dmId = String(payload.dmId ?? '');
      if (!dmId) return;
      const active = Boolean(payload.active) && Number(payload.count) > 0;
      const count = Number(payload.count) || 1;
      store.set((snapshot) => {
        const next = { ...snapshot.dmActiveCalls };
        if (active) next[dmId] = { count, at: Date.now() };
        else delete next[dmId];
        return { dmActiveCalls: next };
      });
      return;
    }

    case 'dm:invite': {
      bumpInvites();
      const invite = payload.invite as { inviter?: { displayName?: string }; groupName?: string | null } | undefined;
      const who = invite?.inviter?.displayName ?? 'Someone';
      toast(
        invite?.groupName
          ? `${who} invited you to ${invite.groupName}.`
          : `${who} invited you to a group.`,
        'info',
      );
      return;
    }

    case 'dm:call-end': {
      const dmId = String(payload.dmId ?? '');
      if (!dmId) return;
      dismissDmCall(dmId);
      store.set((snapshot) => {
        if (!snapshot.dmActiveCalls[dmId]) return {};
        const next = { ...snapshot.dmActiveCalls };
        delete next[dmId];
        return { dmActiveCalls: next };
      });
      // The caller was waiting alone in the room. An ignore or a timeout ends
      // the call, so leave it instead of showing a timer with no one there.
      if (store.get().voice.channelId === `dm:${dmId}`) leaveVoice();
      return;
    }

    case 'voice:error': {
      leaveVoice(false);
      toast(String(payload.message ?? 'Voice failed.'), 'error');
      return;
    }

    case 'friend:request':
    case 'friend:accept':
    case 'friend:remove': {
      void refreshFriends();
      const peer = payload.peer as User | undefined;
      if (peer) {
        if (type === 'friend:request') {
          toast(`${peer.displayName} sent a friend request.`, 'info');
          playSound('friend');
        }
        if (type === 'friend:accept') toast(`${peer.displayName} is now on your list.`, 'success');
      }
      return;
    }

    case 'dm:create': {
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
      return;
    }

    case 'dm:change': {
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
      return;
    }

    case 'dm:removed': {
      const dmId = String(payload.dmId ?? '');
      if (!dmId) return;
      const state = store.get();
      const wasMember = state.dms.some((entry) => entry.dm.id === dmId);
      if (state.voice.channelId === `dm:${dmId}`) leaveVoice();
      dropLocalDms([dmId]);
      if (wasMember) toast('You are no longer in that group.', 'info');
      return;
    }

    case 'dm:update': {
      const dmId = String(payload.dmId);
      const message = payload.message as Message | undefined;
      if (dmId && message) replaceDmMessage(dmId, { ...message, dmId });
      return;
    }

    case 'dm:delete': {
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
      return;
    }

    case 'dm:read': {
      markDmLocal(String(payload.dmId));
      return;
    }

    case 'dm:typing': {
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
      return;
    }

    case 'rtc': {
      handleSignal(String(payload.from), payload.data as never);
      return;
    }

    default:
      return;
  }
}

function leaveChannelVoice(channelId: string) {
  if (store.get().voice.channelId === channelId) leaveVoice();
}

async function refreshGuild(guildId: string) {
  try {
    const data = await api.bootstrap();
    const guild = data.guilds.find((g) => g.id === guildId);
    if (!guild) {
      removeGuild(guildId);
      return;
    }
    store.set((state) => ({
      guilds: state.guilds.map((g) => (g.id === guildId ? guild : g)),
      presence: {
        ...state.presence,
        ...Object.fromEntries(guild.members.map((m: GuildMember) => [m.id, m.status])),
      },
    }));
  } catch {
    /* keep the current view */
  }
}

export { upsertGuild, joinVoice, leaveVoice };
