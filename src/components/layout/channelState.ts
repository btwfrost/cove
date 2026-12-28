import { useEffect, useState, type DragEvent } from 'react';
import { api } from '../../lib/api';
import { applyBootstrap, store, toast } from '../../lib/store';
import type { Channel, ChannelCategory, Guild } from '../../lib/types';
import type { MenuEntry } from '../contextMenu';

const CHANNEL_DRAG = 'text/cove-channel';
const CATEGORY_DRAG = 'text/cove-category';
type DropEdge = 'before' | 'after';

// Browsers hide dataTransfer data during dragover. Remembering the channel
// that started the drag lets rows of another type leave the highlight to their
// category block instead of showing a misleading reorder line.
let activeChannelDrag: Channel | null = null;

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
  categories: ChannelCategory[] | undefined,
): MenuEntry[] {
  return [
    {
      kind: 'item',
      label: 'No category',
      run: () => void moveChannelTo(guildId, channelId, null, null, 'after'),
    },
    ...[...(categories ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((category) => ({
        kind: 'item' as const,
        label: category.name,
        run: () => void moveChannelTo(guildId, channelId, category.id, null, 'after'),
      })),
  ];
}

/** Server order is position, then the order rows arrived in. */
function inPositionOrder(list: Channel[]): Channel[] {
  const arrival = new Map(list.map((channel, index) => [channel.id, index]));
  return [...list].sort(
    (a, b) =>
      (a.position ?? 0) - (b.position ?? 0) ||
      (arrival.get(a.id) ?? 0) - (arrival.get(b.id) ?? 0),
  );
}

/**
 * Moves a channel into a category, or next to another channel of the same
 * type. Only the channels whose position changed are sent to the server.
 */
async function moveChannelTo(
  guildId: string,
  channelId: string,
  categoryId: string | null,
  targetId: string | null,
  edge: DropEdge,
) {
  const guild = store.get().guilds.find((one) => one.id === guildId);
  const dragged = guild?.channels.find((channel) => channel.id === channelId);
  if (!guild || !dragged) return;
  const currentCategory = dragged.categoryId ?? null;
  if (!targetId && currentCategory === categoryId) return;

  const target = targetId ? guild.channels.find((channel) => channel.id === targetId) : null;
  // A drop on a channel of another type just puts it at the end of its own
  // type group inside that category.
  const sameType = Boolean(target && target.type === dragged.type);
  const group = inPositionOrder(
    guild.channels.filter(
      (channel) =>
        channel.id !== dragged.id &&
        (channel.categoryId ?? null) === categoryId &&
        channel.type === dragged.type,
    ),
  );
  let insertAt = group.length;
  if (sameType && target) {
    const at = group.findIndex((channel) => channel.id === target.id);
    if (at >= 0) insertAt = at + (edge === 'after' ? 1 : 0);
  }
  const ordered = [...group];
  ordered.splice(insertAt, 0, { ...dragged, categoryId });

  const updates = new Map<string, { categoryId?: string | null; position: number }>();
  ordered.forEach((channel, position) => {
    const oldPosition = channel.position ?? 0;
    const moved = channel.id === dragged.id;
    const categoryChanged = moved && currentCategory !== categoryId;
    if (!moved && oldPosition === position) return;
    if (moved && !categoryChanged && oldPosition === position) return;
    updates.set(channel.id, categoryChanged ? { categoryId, position } : { position });
  });
  if (updates.size === 0) return;

  store.set((state) => ({
    guilds: state.guilds.map((one) =>
      one.id === guildId
        ? {
            ...one,
            channels: one.channels.map((channel) => {
              const update = updates.get(channel.id);
              return update ? { ...channel, ...update } : channel;
            }),
          }
        : one,
    ),
  }));
  try {
    await Promise.all(
      [...updates].map(([id, body]) => api.updateChannel(id, body)),
    );
    if (currentCategory !== categoryId) {
      toast(categoryId ? 'Channel moved.' : 'Channel moved out of its category.', 'success');
    }
    // The server also sends the new layout; a fresh copy keeps every client equal.
    void api.bootstrap().then(applyBootstrap).catch(() => undefined);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not move the channel.', 'error');
    void api.bootstrap().then(applyBootstrap).catch(() => undefined);
  }
}

/** Starts a channel drag; folder headers and other channels accept it. */
export function startChannelDrag(event: DragEvent, channel: Channel) {
  activeChannelDrag = channel;
  event.dataTransfer.setData(CHANNEL_DRAG, channel.id);
  event.dataTransfer.effectAllowed = 'move';
}

/** Clears the remembered drag after a drop or a cancelled drag. */
export function endChannelDrag() {
  activeChannelDrag = null;
}

/** Reads the dragged channel id from a drop. */
function draggedChannel(event: DragEvent): string | null {
  return event.dataTransfer.getData(CHANNEL_DRAG) || null;
}

/** Drop target for one channel: reorders before or after it. */
export function useChannelDrop(guildId: string, target: Channel) {
  const [over, setOver] = useState<DropEdge | null>(null);
  const clear = () => setOver(null);
  return {
    over,
    clear,
    dragProps: {
      onDragOver(event: DragEvent) {
        if (!Array.from(event.dataTransfer.types).includes(CHANNEL_DRAG)) return;
        if (
          !activeChannelDrag ||
          activeChannelDrag.id === target.id ||
          activeChannelDrag.type !== target.type
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        const rect = event.currentTarget.getBoundingClientRect();
        setOver(event.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
      },
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null);
      },
      onDrop(event: DragEvent) {
        if (!Array.from(event.dataTransfer.types).includes(CHANNEL_DRAG)) return;
        const dragged = draggedChannel(event);
        if (!dragged || dragged === target.id) return;
        const guild = store.get().guilds.find((one) => one.id === guildId);
        const source = guild?.channels.find((channel) => channel.id === dragged);
        // A drop on another type belongs to the category block, which puts
        // the channel at the end of its own type group.
        if (!source || source.type !== target.type) return;
        event.preventDefault();
        event.stopPropagation();
        activeChannelDrag = null;
        const rect = event.currentTarget.getBoundingClientRect();
        const edge: DropEdge = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        setOver(null);
        void moveChannelTo(guildId, dragged, target.categoryId ?? null, target.id, edge);
      },
    },
  };
}

/** Starts a category drag from its header. */
export function startCategoryDrag(event: DragEvent, categoryId: string) {
  event.dataTransfer.setData(CATEGORY_DRAG, categoryId);
  event.dataTransfer.effectAllowed = 'move';
}

async function moveCategoryTo(
  guildId: string,
  categoryId: string,
  targetId: string,
  edge: DropEdge,
) {
  const guild = store.get().guilds.find((one) => one.id === guildId);
  const current = [...(guild?.categories ?? [])].sort((a, b) => a.position - b.position);
  const dragged = current.find((category) => category.id === categoryId);
  if (!dragged) return;
  const rest = current.filter((category) => category.id !== categoryId);
  const targetIndex = rest.findIndex((category) => category.id === targetId);
  if (targetIndex < 0) return;
  const next = [...rest];
  next.splice(targetIndex + (edge === 'after' ? 1 : 0), 0, dragged);
  const updates = next
    .map((category, position) => ({ id: category.id, position }))
    .filter((one) => current.find((category) => category.id === one.id)?.position !== one.position);
  if (updates.length === 0) return;

  store.set((state) => ({
    guilds: state.guilds.map((one) =>
      one.id === guildId
        ? { ...one, categories: next.map((category, position) => ({ ...category, position })) }
        : one,
    ),
  }));
  try {
    await Promise.all(updates.map((one) => api.updateCategory(one.id, { position: one.position })));
    void api.bootstrap().then(applyBootstrap).catch(() => undefined);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not move the category.', 'error');
    void api.bootstrap().then(applyBootstrap).catch(() => undefined);
  }
}

/** Drop target for a category block: puts a dragged category before or after it. */
export function useCategoryMoveDrop(guildId: string, targetId: string) {
  const [edge, setEdge] = useState<DropEdge | null>(null);
  const clear = () => setEdge(null);
  return {
    edge,
    clear,
    dragProps: {
      onDragOver(event: DragEvent): boolean {
        if (!Array.from(event.dataTransfer.types).includes(CATEGORY_DRAG)) return false;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        const rect = event.currentTarget.getBoundingClientRect();
        setEdge(event.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
        return true;
      },
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setEdge(null);
      },
      onDrop(event: DragEvent): boolean {
        if (!Array.from(event.dataTransfer.types).includes(CATEGORY_DRAG)) return false;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const where: DropEdge = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        setEdge(null);
        const dragged = event.dataTransfer.getData(CATEGORY_DRAG) || null;
        if (dragged && dragged !== targetId) void moveCategoryTo(guildId, dragged, targetId, where);
        return true;
      },
    },
  };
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
        activeChannelDrag = null;
        if (dragged) void moveChannelTo(guildId, dragged, categoryId, null, 'after');
      },
    },
  };
}
