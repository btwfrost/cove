import { useEffect, useState, type DragEvent } from 'react';
import { api } from '../../lib/api';
import { applyBootstrap, store, toast } from '../../lib/store';
import type { ChannelCategory, Guild } from '../../lib/types';
import type { MenuEntry } from '../contextMenu';

const CHANNEL_DRAG = 'text/cove-channel';

/** Owners, admins and members with the channel permission may edit the list. */
export function canManageChannels(guild: Guild, userId: string | undefined) {
  if (guild.role === 'owner' || guild.role === 'admin') return true;
  const mine = guild.members.find((member) => member.id === userId);
  return Boolean(mine?.permissions?.includes('manageChannels'));
}

/** Which folders are folded, remembered per server. */
export function useCollapsedFolders(guildId: string) {
  const key = `cove:folders:${guildId}`;
  const [closed, setClosed] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      setClosed(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      setClosed([]);
    }
  }, [key]);
  function toggle(id: string) {
    setClosed((list) => {
      const next = list.includes(id) ? list.filter((one) => one !== id) : [...list, id];
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* a full or blocked storage just forgets the fold */
      }
      return next;
    });
  }
  return { closed, toggle };
}

/** Menu lines that put a channel in a folder, or back at the top. */
export function categoryChoices(
  guildId: string,
  channelId: string,
  current: string | null,
  categories: ChannelCategory[] | undefined,
): MenuEntry[] {
  return [
    {
      kind: 'item',
      label: 'No category',
      run: () => void moveToCategory(guildId, channelId, null, current),
    },
    ...[...(categories ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((category) => ({
        kind: 'item' as const,
        label: category.name,
        run: () => void moveToCategory(guildId, channelId, category.id, current),
      })),
  ];
}

/** Moves one channel into a category, or out of every category. */
export async function moveToCategory(
  guildId: string,
  channelId: string,
  categoryId: string | null,
  current: string | null,
) {
  if ((current ?? null) === categoryId) return;
  try {
    await api.updateChannel(channelId, { categoryId });
    store.set((state) => ({
      guilds: state.guilds.map((guild) =>
        guild.id === guildId
          ? {
              ...guild,
              channels: guild.channels.map((channel) =>
                channel.id === channelId ? { ...channel, categoryId } : channel,
              ),
            }
          : guild,
      ),
    }));
    toast(categoryId ? 'Channel moved.' : 'Channel moved out of its category.', 'success');
    // The server also sends the new layout; a fresh copy keeps every client equal.
    void api.bootstrap().then(applyBootstrap).catch(() => undefined);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not move the channel.', 'error');
  }
}

/** The category a channel sits in right now, or null. */
function categoryOf(guildId: string, channelId: string): string | null {
  const guild = store.get().guilds.find((one) => one.id === guildId);
  return guild?.channels.find((channel) => channel.id === channelId)?.categoryId ?? null;
}

/** Starts a channel drag; the folder headers and the loose list accept it. */
export function startChannelDrag(event: DragEvent, channelId: string) {
  event.dataTransfer.setData(CHANNEL_DRAG, channelId);
  event.dataTransfer.effectAllowed = 'move';
}

/** Reads the dragged channel id from a drop. */
function draggedChannel(event: DragEvent): string | null {
  return event.dataTransfer.getData(CHANNEL_DRAG) || null;
}

/** Drop targets shared by the loose list and every category header. */
export function useCategoryDrop(guildId: string, categoryId: string | null) {
  const [over, setOver] = useState(false);
  return {
    over,
    dragProps: {
      onDragOver(event: DragEvent) {
        if (!Array.from(event.dataTransfer.types).includes(CHANNEL_DRAG)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setOver(true);
      },
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      },
      onDrop(event: DragEvent) {
        event.preventDefault();
        setOver(false);
        const dragged = draggedChannel(event);
        if (dragged) void moveToCategory(guildId, dragged, categoryId, categoryOf(guildId, dragged));
      },
    },
  };
}
