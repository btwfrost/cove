import { upsertGuild } from '../../lib/chat';
import { store } from '../../lib/store';
import type { Guild } from '../../lib/types';

export function revealGuild(guild: Guild) {
  upsertGuild(guild);
  store.set({ view: 'guild', activeGuildId: guild.id, activeDmId: null, mobile: 'chat' });
  const text = guild.channels.find((channel) => channel.type === 'text');
  if (text) {
    store.set({ activeChannelId: text.id });
    void import('../../lib/chat').then((mod) => mod.loadMessages(text.id));
  }
}
