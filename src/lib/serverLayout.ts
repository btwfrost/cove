import COVE_CONFIG from '../../shared/coveConfig.json';
import type { Guild, ServerFolder, ServerLayout, ServerLayoutItem } from './types';

/**
 * The server rail is arranged like Discord folders: an ordered list of single
 * servers and folders of servers. Every change keeps the list in one clean
 * shape before it is stored or sent to the server.
 */

export const FOLDER_COLORS: string[] = [...COVE_CONFIG.folderColors];

export const DEFAULT_FOLDER_COLOR = COVE_CONFIG.defaultFolderColor;
export const MAX_FOLDER_NAME = COVE_CONFIG.maxFolderName;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX_RE = /^#[0-9a-f]{6}$/i;

function newId(): string {
  return crypto.randomUUID();
}

export function cleanFolderName(value: unknown): string {
  return (
    String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, COVE_CONFIG.maxFolderName) || 'Folder'
  );
}

function cleanColor(value: unknown): string {
  return HEX_RE.test(String(value ?? '')) ? String(value).toLowerCase() : DEFAULT_FOLDER_COLOR;
}

export function normalizeServerLayout(
  layout: ServerLayout | null | undefined,
  guilds: Guild[],
): ServerLayout {
  const known = new Map(guilds.map((guild) => [guild.id, guild]));
  const seen = new Set<string>();
  const seenFolders = new Set<string>();
  const items: ServerLayoutItem[] = [];
  let folderCount = 0;

  if (layout && Array.isArray(layout.items)) {
    for (const entry of layout.items.slice(0, COVE_CONFIG.maxLayoutEntries)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'guild') {
        if (!known.has(entry.id) || seen.has(entry.id)) continue;
        seen.add(entry.id);
        items.push({ type: 'guild', id: entry.id });
        continue;
      }
      if (entry.type === 'folder') {
        if (folderCount >= COVE_CONFIG.maxFolders) continue;
        let id = String((entry as ServerFolder).id ?? '');
        if (!ID_RE.test(id) || seenFolders.has(id)) id = newId();
        seenFolders.add(id);
        const guildIds: string[] = [];
        for (const guildId of Array.isArray(entry.guildIds)
          ? entry.guildIds.slice(0, COVE_CONFIG.maxFolderMembers)
          : []) {
          if (typeof guildId !== 'string') continue;
          if (!known.has(guildId) || seen.has(guildId)) continue;
          seen.add(guildId);
          guildIds.push(guildId);
        }
        if (guildIds.length === 0) continue;
        folderCount += 1;
        items.push({
          type: 'folder',
          id,
          name: cleanFolderName(entry.name),
          color: cleanColor(entry.color),
          guildIds,
        });
      }
    }
  }

  for (const guild of guilds) {
    if (!seen.has(guild.id)) items.push({ type: 'guild', id: guild.id });
  }
  return { items };
}

/** Where a server sits in the rail: a top-level item, or a folder in that item. */
export type GuildPlace = {
  itemIndex: number;
  folderIndex: number | null;
  folder: ServerFolder | null;
};

export function findGuildPlace(layout: ServerLayout, guildId: string): GuildPlace | null {
  for (let itemIndex = 0; itemIndex < layout.items.length; itemIndex += 1) {
    const item = layout.items[itemIndex];
    if (item.type === 'guild') {
      if (item.id === guildId) return { itemIndex, folderIndex: null, folder: null };
    } else {
      const folderIndex = item.guildIds.indexOf(guildId);
      if (folderIndex >= 0) return { itemIndex, folderIndex, folder: item };
    }
  }
  return null;
}

/** Removes a server from wherever it sits. Drops a folder left empty. */
function removeGuild(layout: ServerLayout, guildId: string): ServerLayout {
  const items: ServerLayoutItem[] = [];
  for (const item of layout.items) {
    if (item.type === 'guild') {
      if (item.id !== guildId) items.push(item);
      continue;
    }
    const guildIds = item.guildIds.filter((id) => id !== guildId);
    if (guildIds.length === item.guildIds.length) {
      items.push(item);
    } else if (guildIds.length > 0) {
      items.push({ ...item, guildIds });
    }
  }
  return { items };
}

/**
 * Insert before the item that was at slotIndex in the original list. The list
 * has already lost the dragged item, so removed items before the slot shift
 * the position back by one.
 */
function insertAtSlot(
  originalItems: ServerLayoutItem[],
  filteredItems: ServerLayoutItem[],
  removedIndexes: number[],
  slotIndex: number,
  newItem: ServerLayoutItem,
): ServerLayout {
  const clamped = Math.max(0, Math.min(slotIndex, originalItems.length));
  const beforeId = originalItems[clamped]?.id ?? null;
  if (beforeId && beforeId === newItem.id) return { items: filteredItems };
  let at: number;
  if (!beforeId) {
    at = filteredItems.length;
  } else {
    const found = filteredItems.findIndex((item) => item.id === beforeId);
    if (found >= 0) {
      at = found;
    } else {
      const removedBefore = removedIndexes.filter((index) => index < clamped).length;
      at = Math.max(0, Math.min(filteredItems.length, clamped - removedBefore));
    }
  }
  return {
    items: [...filteredItems.slice(0, at), newItem, ...filteredItems.slice(at)],
  };
}

/** Move a server between rail items (drop slot). It leaves any folder. */
export function moveGuildToSlot(
  layout: ServerLayout,
  guildId: string,
  slotIndex: number,
  guilds: Guild[],
): ServerLayout {
  const base = normalizeServerLayout(layout, guilds);
  const place = findGuildPlace(base, guildId);
  if (!place) return base;
  const source = base.items[place.itemIndex];
  const sourceIsFolder = source.type === 'folder';
  const filtered = removeGuild(base, guildId);
  const removedIndexes: number[] = [];
  if (!sourceIsFolder) removedIndexes.push(place.itemIndex);
  else if (!filtered.items.some((item) => item.id === source.id)) removedIndexes.push(place.itemIndex);
  return insertAtSlot(
    base.items,
    filtered.items,
    removedIndexes,
    slotIndex,
    { type: 'guild', id: guildId },
  );
}

/** Drop a folder on a rail slot to change its place. */
export function moveFolderToSlot(
  layout: ServerLayout,
  folderId: string,
  slotIndex: number,
): ServerLayout {
  const sourceIndex = layout.items.findIndex((item) => item.id === folderId);
  if (sourceIndex < 0) return layout;
  const source = layout.items[sourceIndex];
  if (source.type !== 'folder') return layout;
  const filtered = layout.items.filter((_, index) => index !== sourceIndex);
  return insertAtSlot(layout.items, filtered, [sourceIndex], slotIndex, source);
}

/** Drop a server on another server: join a folder, or make a new one. */
export function moveGuildOntoGuild(
  layout: ServerLayout,
  guildId: string,
  targetId: string,
  guilds: Guild[],
): ServerLayout {
  if (guildId === targetId) return layout;
  const base = normalizeServerLayout(layout, guilds);
  const filtered = removeGuild(base, guildId);
  for (let index = 0; index < filtered.items.length; index += 1) {
    const item = filtered.items[index];
    if (item.type === 'guild') {
      if (item.id !== targetId) continue;
      const folder: ServerFolder = {
        type: 'folder',
        id: newId(),
        name: 'New folder',
        color: DEFAULT_FOLDER_COLOR,
        guildIds: [targetId, guildId],
      };
      return {
        items: [...filtered.items.slice(0, index), folder, ...filtered.items.slice(index + 1)],
      };
    }
    const at = item.guildIds.indexOf(targetId);
    if (at < 0) continue;
    const guildIds = [...item.guildIds];
    guildIds.splice(at + 1, 0, guildId);
    return {
      items: filtered.items.map((entry, itemIndex) =>
        itemIndex === index ? { ...item, guildIds } : entry,
      ),
    };
  }
  return base;
}

/** Drop a server on a folder to put it inside. */
export function moveGuildToFolder(
  layout: ServerLayout,
  guildId: string,
  folderId: string,
  guilds: Guild[],
): ServerLayout {
  const base = normalizeServerLayout(layout, guilds);
  if (!findGuildPlace(base, guildId)) return base;
  const filtered = removeGuild(base, guildId);
  let placed = false;
  const items = filtered.items.map((item) => {
    if (item.type !== 'folder' || item.id !== folderId || placed) return item;
    placed = true;
    return { ...item, guildIds: [...item.guildIds, guildId] };
  });
  if (!placed) return base;
  return { items };
}

/** Take a server out of its folder and put it beside the folder. */
export function removeGuildFromFolder(
  layout: ServerLayout,
  guildId: string,
  guilds: Guild[],
): ServerLayout {
  const base = normalizeServerLayout(layout, guilds);
  const place = findGuildPlace(base, guildId);
  if (!place || place.folderIndex === null) return base;
  const folder = base.items[place.itemIndex];
  if (folder.type !== 'folder') return base;
  const filtered = removeGuild(base, guildId);
  const stillThere = filtered.items.findIndex((item) => item.id === folder.id);
  const at =
    stillThere >= 0 ? stillThere + 1 : Math.min(place.itemIndex, filtered.items.length);
  return {
    items: [
      ...filtered.items.slice(0, at),
      { type: 'guild', id: guildId },
      ...filtered.items.slice(at),
    ],
  };
}

/** Put one server in a new folder and return the folder id for the editor. */
export function createFolderForGuild(
  layout: ServerLayout,
  guildId: string,
  guilds: Guild[],
): { layout: ServerLayout; folderId: string | null } {
  const base = normalizeServerLayout(layout, guilds);
  const place = findGuildPlace(base, guildId);
  if (!place) return { layout: base, folderId: null };
  const source = base.items[place.itemIndex];
  const filtered = removeGuild(base, guildId);
  const folderId = newId();
  const folder: ServerFolder = {
    type: 'folder',
    id: folderId,
    name: 'New folder',
    color: DEFAULT_FOLDER_COLOR,
    guildIds: [guildId],
  };
  let at: number;
  if (source.type === 'guild') {
    at = Math.min(place.itemIndex, filtered.items.length);
  } else {
    const sourceIndex = filtered.items.findIndex((item) => item.id === source.id);
    at = sourceIndex >= 0 ? sourceIndex + 1 : filtered.items.length;
  }
  return {
    layout: {
      items: [...filtered.items.slice(0, at), folder, ...filtered.items.slice(at)],
    },
    folderId,
  };
}

export function renameFolder(
  layout: ServerLayout,
  folderId: string,
  name: string,
): ServerLayout {
  return {
    items: layout.items.map((item) =>
      item.type === 'folder' && item.id === folderId
        ? { ...item, name: cleanFolderName(name) }
        : item,
    ),
  };
}

export function setFolderColor(
  layout: ServerLayout,
  folderId: string,
  color: string,
): ServerLayout {
  return {
    items: layout.items.map((item) =>
      item.type === 'folder' && item.id === folderId
        ? { ...item, color: cleanColor(color) }
        : item,
    ),
  };
}

/** Removing a folder puts its servers back as single icons. */
export function deleteFolder(layout: ServerLayout, folderId: string): ServerLayout {
  const items: ServerLayoutItem[] = [];
  for (const item of layout.items) {
    if (item.type === 'folder' && item.id === folderId) {
      for (const guildId of item.guildIds) items.push({ type: 'guild', id: guildId });
    } else {
      items.push(item);
    }
  }
  return { items };
}

/** Move up or down for touch screens and keyboard menus. */
export function shiftGuild(
  layout: ServerLayout,
  guildId: string,
  delta: number,
  guilds: Guild[],
): ServerLayout {
  const base = normalizeServerLayout(layout, guilds);
  const place = findGuildPlace(base, guildId);
  if (!place) return base;
  if (place.folderIndex !== null) {
    const folder = base.items[place.itemIndex];
    if (folder.type !== 'folder') return base;
    const next = place.folderIndex + delta;
    if (next < 0 || next >= folder.guildIds.length) return base;
    const guildIds = [...folder.guildIds];
    [guildIds[place.folderIndex], guildIds[next]] = [guildIds[next], guildIds[place.folderIndex]];
    return {
      items: base.items.map((item, index) =>
        index === place.itemIndex ? { ...folder, guildIds } : item,
      ),
    };
  }
  const next = place.itemIndex + delta;
  if (next < 0 || next >= base.items.length) return base;
  const items = [...base.items];
  [items[place.itemIndex], items[next]] = [items[next], items[place.itemIndex]];
  return { items };
}

export function shiftFolder(
  layout: ServerLayout,
  folderId: string,
  delta: number,
  guilds: Guild[],
): ServerLayout {
  const base = normalizeServerLayout(layout, guilds);
  const index = base.items.findIndex((item) => item.type === 'folder' && item.id === folderId);
  if (index < 0) return base;
  const next = index + delta;
  if (next < 0 || next >= base.items.length) return base;
  const items = [...base.items];
  [items[index], items[next]] = [items[next], items[index]];
  return { items };
}
