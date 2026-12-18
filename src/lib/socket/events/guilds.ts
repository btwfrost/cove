// Server, channel and role events for the current guild list.
import { api } from '../../api';
import {
  markChannelAccessStale,
  refreshChannelAccess,
  removeGuild,
} from '../../chat';
import { roleEventTouchesMe } from '../../roleEvent';
import { applyBootstrap, store, toast } from '../../store';
import type { Channel, Guild, GuildMember } from '../../types';
import { leaveVoice } from '../../voice';
import { resync } from '../session';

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

/** The Welcome screen settings changed; open tabs read them again. */
export function handleGuildWelcome(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId ?? '');
  if (!guildId) return;
  window.dispatchEvent(new CustomEvent('cove:welcome-changed', { detail: { guildId } }));
}

export function handleGuildEvents(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId ?? '');
  if (!guildId) return;
  window.dispatchEvent(
    new CustomEvent('cove:events-changed', { detail: { guildId } }),
  );
}

export function handleGuildUpdateOrJoin(payload: Record<string, unknown>) {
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
}

/** The server tells each member when screening starts, stops or resets. */
export function handleGuildScreening(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId ?? '');
  if (!guildId) return;
  const screeningRequired = payload.screeningRequired === true;
  const reviewPending = payload.reviewPending === true;
  store.set((state) => ({
    guilds: state.guilds.map((g) =>
      g.id === guildId ? { ...g, screeningRequired, reviewPending } : g,
    ),
  }));
}

/** The review queue changed: the Onboarding tab reloads its list. */
export function handleGuildReview(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId ?? '');
  window.dispatchEvent(new CustomEvent('cove:review-changed', { detail: { guildId } }));
}

/** A moderator approved or denied this member's join request. */
export function handleGuildReviewResult(payload: Record<string, unknown>) {
  const guildName = String(payload.guildName ?? 'the server');
  if (payload.approved === true) {
    toast(`Your request to join ${guildName} was approved.`, 'success');
  } else {
    toast(`Your request to join ${guildName} was declined.`, 'info');
  }
}

export function handleGuildMembersRemovedDelete(payload: Record<string, unknown>) {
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
}

export function handleChannelCreate(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId);
  const channel = payload.channel as Channel;
  store.set((state) => ({
    guilds: state.guilds.map((guild) =>
      guild.id === guildId ? { ...guild, channels: [...guild.channels, channel] } : guild,
    ),
  }));
}

export function handleChannelUpdate(payload: Record<string, unknown>) {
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
}

export function handleChannelPermissions(payload: Record<string, unknown>) {
  // The override may have changed this member's write access while the
  // channel was already cached. Read the one flag, then the sidebar.
  void refreshChannelAccess(String(payload.channelId ?? ''));
  void api
    .bootstrap()
    .then((data) => applyBootstrap(data))
    .catch(() => undefined);
}

export function handleGuildEmojis(payload: Record<string, unknown>) {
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
}

export function handleGuildStickers(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId ?? '');
  if (!store.get().guilds.some((guild) => guild.id === guildId)) return;
  void api
    .guildStickers(guildId)
    .then(({ stickers }) => {
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? {
                ...guild,
                stickers: stickers.map(({ id, name, description, url }) => ({
                  id,
                  name,
                  description,
                  url,
                })),
              }
            : guild,
        ),
      }));
    })
    .catch(() => undefined);
}

export function handleGuildSounds(payload: Record<string, unknown>) {
  const guildId = String(payload.guildId ?? '');
  if (!store.get().guilds.some((guild) => guild.id === guildId)) return;
  void api
    .guildSounds(guildId)
    .then(({ sounds }) => {
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? { ...guild, sounds: sounds.map(({ id, name, url }) => ({ id, name, url })) }
            : guild,
        ),
      }));
    })
    .catch(() => undefined);
}

export function handleGuildLayout() {
  // The channel folders changed: fetch the guild again so the sidebar
  // matches the server without a reload.
  void api
    .bootstrap()
    .then((data) => applyBootstrap(data))
    .catch(() => undefined);
}

export function handleChannelDelete(payload: Record<string, unknown>) {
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
    const next =
      guild?.channels.find((c) => c.type === 'text' && c.id !== channelId) ??
      guild?.channels.find((c) => c.type === 'forum' && c.id !== channelId);
    if (next) {
      store.set({ activeChannelId: next.id });
      if (next.type === 'text') {
        void import('../../chat').then((mod) => mod.loadMessages(next.id));
      }
    } else {
      store.set({ activeChannelId: null });
    }
  }
}
