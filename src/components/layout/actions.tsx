import { api } from '../../lib/api';
import { setActiveDm, store, toast } from '../../lib/store';

/** Shared work for the right-click menus, so every panel does the same thing. */

export async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done, 'success');
  } catch {
    toast('The browser would not copy. Select the text by hand.', 'error');
  }
}

export function channelLink(guildId: string, channelId: string) {
  return `${window.location.origin}/g/${guildId}/${channelId}`;
}

export async function openDmWith(userId: string) {
  try {
    const { dm } = await api.openDm(userId);
    store.set((state) => ({
      dms: state.dms.some((entry) => entry.dm.id === dm.id)
        ? state.dms
        : [{ dm, unread: 0 }, ...state.dms],
    }));
    setActiveDm(dm.id);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not open that conversation.', 'error');
  }
}

export async function deleteChannelWith(guildId: string, channelId: string, name: string) {
  if (!window.confirm(`Delete #${name}? Its messages go too.`)) return;
  try {
    await api.deleteChannel(channelId);
    const state = store.get();
    const guild = state.guilds.find((entry) => entry.id === guildId);
    const rest = guild ? guild.channels.filter((entry) => entry.id !== channelId) : [];
    const nextText = rest.find((entry) => entry.type === 'text');
    store.set((snapshot) => ({
      guilds: snapshot.guilds.map((entry) =>
        entry.id === guildId ? { ...entry, channels: rest } : entry,
      ),
      activeChannelId:
        snapshot.activeChannelId === channelId ? (nextText?.id ?? null) : snapshot.activeChannelId,
    }));
    toast('Channel deleted.', 'info');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not delete the channel.', 'error');
  }
}

export async function setSlowMode(channelId: string, seconds: number) {
  try {
    const res = await fetch(`/api/channels/${channelId}/slowmode`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seconds }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(data?.error ?? 'Slow mode was not saved.');
    }
    toast(seconds === 0 ? 'Slow mode is off.' : `Slow mode: one message per ${seconds} s.`, 'info');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Slow mode was not saved.', 'error');
  }
}

export const SLOW_CHOICES = [0, 5, 10, 30, 60];
