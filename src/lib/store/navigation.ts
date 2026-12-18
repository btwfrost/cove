import { store } from './core';

export function openGuild(guildId: string) {
  store.set({ view: 'guild', activeDmId: null });
  setActiveGuild(guildId);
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
  const chat =
    current && (current.type === 'text' || current.type === 'forum')
      ? current
      : (guild.channels.find((c) => c.type === 'text') ??
        guild.channels.find((c) => c.type === 'forum'));
  store.set({
    view: 'guild',
    activeGuildId: guildId,
    activeChannelId: chat ? chat.id : state.activeChannelId,
  });
}
