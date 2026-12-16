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
  const text = current && current.type === 'text' ? current : guild.channels.find((c) => c.type === 'text');
  store.set({
    view: 'guild',
    activeGuildId: guildId,
    activeChannelId: text ? text.id : state.activeChannelId,
  });
}
