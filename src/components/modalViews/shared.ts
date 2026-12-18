import { upsertGuild } from '../../lib/chat';
import { store } from '../../lib/store';
import type { Guild } from '../../lib/types';

export function revealGuild(guild: Guild) {
  upsertGuild(guild);
  store.set({ view: 'guild', activeGuildId: guild.id, activeDmId: null, mobile: 'chat' });
  const channel =
    guild.channels.find((entry) => entry.type === 'text') ??
    guild.channels.find((entry) => entry.type === 'forum');
  if (channel) {
    store.set({ activeChannelId: channel.id });
    if (channel.type === 'text') {
      void import('../../lib/chat').then((mod) => mod.loadMessages(channel.id));
    }
  }
}
