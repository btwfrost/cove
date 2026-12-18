import { api } from '../../lib/api';
import { markRecentDm } from '../../lib/dmList';
import {
  applyBlockLocally,
  refreshDms,
  refreshFriends,
  setActiveDm,
  store,
  toast,
  upsertDmSummary,
} from '../../lib/store';
import { leaveVoice } from '../../lib/socket';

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
    const { dm, unread } = await api.openDm(userId);
    markRecentDm(dm.id);
    // Replace the row even when it exists: a pending request can become
    // accepted on the server, and the open view must show the composer.
    upsertDmSummary(dm, unread);
    setActiveDm(dm.id);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not open that conversation.', 'error');
  }
}

export async function blockPerson(userId: string, name: string): Promise<boolean> {
  if (
    !window.confirm(
      `Block ${name}? Your friendship ends, they cannot message or call you, and they are removed from groups you share.`,
    )
  ) {
    return false;
  }
  try {
    await api.blockUser(userId);
    const removedIds = applyBlockLocally(userId);
    const channelId = store.get().voice.channelId;
    if (channelId?.startsWith('dm:') && removedIds.includes(channelId.slice(3))) {
      leaveVoice();
    }
    void refreshFriends();
    void refreshDms();
    toast(`${name} is blocked.`, 'success');
    return true;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not block that person.', 'error');
    return false;
  }
}

export async function deleteChannelWith(guildId: string, channelId: string, name: string) {
  if (!window.confirm(`Delete #${name}? Its messages go too.`)) return;
  try {
    await api.deleteChannel(channelId);
    const state = store.get();
    const guild = state.guilds.find((entry) => entry.id === guildId);
    const rest = guild ? guild.channels.filter((entry) => entry.id !== channelId) : [];
    const nextText =
      rest.find((entry) => entry.type === 'text') ?? rest.find((entry) => entry.type === 'forum');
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
