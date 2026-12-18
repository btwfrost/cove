import type { PresenceStatus } from '../types';
import { store } from './core';
import type { State } from './state';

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

/** Text and forum channels with something new, newest first. The open channel is left out. */
export function unreadChannelRows(state: State): UnreadChannelRow[] {
  const rows: UnreadChannelRow[] = [];
  for (const guild of state.guilds) {
    for (const channel of guild.channels) {
      if ((channel.type !== 'text' && channel.type !== 'forum') || channel.id === state.activeChannelId) continue;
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

export function noticeMuted(guildId: string | null, channelId: string) {
  const prefs = store.get().notificationPrefs;
  const now = Date.now();
  const active = (key: string, level: string | undefined) =>
    level !== undefined && (!prefs.expires?.[key] || prefs.expires[key] > now);
  if (active(channelId, prefs.channels[channelId])) return prefs.channels[channelId] === 'none';
  if (guildId && active(guildId, prefs.guilds[guildId])) return prefs.guilds[guildId] === 'none';
  return false;
}

export function incomingRequests(state: State) {
  return state.friends?.incoming.length ?? 0;
}

export function dmUnread(state: State) {
  return state.dms.reduce((total, entry) => total + Math.max(0, entry.unread), 0);
}

/** Pending message requests sent to this account by someone else. */
export function incomingDmRequests(state: State) {
  return state.dms.filter(
    (entry) =>
      entry.dm.requestState === 'pending' &&
      Boolean(entry.dm.requestedBy) &&
      entry.dm.requestedBy !== state.user?.id,
  ).length;
}

export function dmById(state: State, id: string | null) {
  if (!id) return null;
  return state.dms.find((entry) => entry.dm.id === id)?.dm ?? null;
}
