import { applyAccountAppearance } from '../appearanceSync';
import { markChannelLoaded } from '../messageCache';
import type { Bootstrap, PresenceStatus } from '../types';
import { applyAccent } from './appearance';
import { store } from './core';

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
    canCreatePolls: initial
      ? { ...known.canCreatePolls, [initial.channelId]: initial.canCreatePolls !== false }
      : known.canCreatePolls,
    canPin: initial
      ? { ...known.canPin, [initial.channelId]: initial.canPin === true }
      : known.canPin,
    canManageMessages: initial
      ? { ...known.canManageMessages, [initial.channelId]: initial.canManageMessages === true }
      : known.canManageMessages,
    canSendStale,
    notificationPrefs: data.notificationPrefs ?? { guilds: {}, channels: {}, expires: {} },
    savedIds: Object.fromEntries((data.savedIds ?? []).map((id) => [id, true] as const)),
    siteOrigin: data.siteOrigin ?? null,
    presence,
    presenceAt,
    lastSeenAt,
  });
  applyAccent(data.user.accent);
}
