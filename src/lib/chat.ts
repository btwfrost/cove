import { api } from './api';
import { store, toast } from './store';
import type { Guild, Message, User } from './types';

export async function loadMessages(channelId: string) {
  const state = store.get();
  if (state.messages[channelId]) {
    markRead(channelId);
    return;
  }
  try {
    const data = await api.messages(channelId);
    store.set((current) => ({
      messages: { ...current.messages, [channelId]: data.messages },
      hasMore: { ...current.hasMore, [channelId]: data.hasMore },
    }));
    markRead(channelId);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not load messages.', 'error');
  }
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

export async function sendMessage(channelId: string, content: string) {
  const state = store.get();
  const user = state.user;
  if (!user || !content.trim()) return;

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
  };
  store.set((snapshot) => ({
    messages: { ...snapshot.messages, [channelId]: [...(snapshot.messages[channelId] ?? []), optimistic] },
  }));

  try {
    const { message } = await api.sendMessage(channelId, { content: content.trim(), id });
    replaceMessage(message);
  } catch (error) {
    store.set((snapshot) => ({
      messages: {
        ...snapshot.messages,
        [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Message failed to send.', 'error');
  }
}

export function replaceMessage(message: Message) {
  store.set((snapshot) => {
    const list = snapshot.messages[message.channelId];
    if (!list) return {};
    const exists = list.some((m) => m.id === message.id);
    return {
      messages: {
        ...snapshot.messages,
        [message.channelId]: exists
          ? list.map((m) => (m.id === message.id ? { ...message, pending: false } : m))
          : [...list, message],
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
    const { message } = await api.react(messageId, emoji);
    replaceMessage(message);
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not react.', 'error');
    return null;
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

export function setPresence(userId: string, status: string) {
  store.set((snapshot) => ({
    presence: {
      ...snapshot.presence,
      [userId]: status === 'invisible' ? 'offline' : (status as never),
    },
  }));
}

