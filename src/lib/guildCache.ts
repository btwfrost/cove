import { store } from './store';
import type { Guild, User } from './types';
import { loadMessages, markRead } from './channelLoading';

export function upsertGuild(guild: Guild) {
  store.set((snapshot) => {
    const exists = snapshot.guilds.some((g) => g.id === guild.id);
    const guilds = exists
      ? snapshot.guilds.map((g) => (g.id === guild.id ? guild : g))
      : [...snapshot.guilds, guild];
    const activeGuildId = exists ? snapshot.activeGuildId : guild.id;
    const text = guild.channels.find((c) => c.type === 'text');
    return {
      guilds,
      activeGuildId,
      activeChannelId: exists
        ? snapshot.activeChannelId
        : text
          ? text.id
          : snapshot.activeChannelId,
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
