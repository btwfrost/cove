import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { Check, Compass, Plus, Trash2, X } from 'lucide-react';
import {
  dmUnread,
  incomingRequests,
  openDms,
  openGuild,
  openModal,
  unreadCount,
  updateServerLayout,
  useApp,
} from '../../lib/store';
import type { Guild, ServerFolder, ServerLayout } from '../../lib/types';
import {
  FOLDER_COLORS,
  createFolderForGuild,
  deleteFolder,
  moveFolderToSlot,
  normalizeServerLayout,
  moveGuildOntoGuild,
  moveGuildToFolder,
  moveGuildToSlot,
  removeGuildFromFolder,
  renameFolder,
  setFolderColor,
  shiftFolder,
  shiftGuild,
} from '../../lib/serverLayout';
import { Logo } from '../ui';

type DragPayload = { kind: 'guild'; id: string } | { kind: 'folder'; id: string };
type MenuState = { x: number; y: number } & (
  | { kind: 'guild'; id: string }
  | { kind: 'folder'; id: string }
);

const DRAG_TYPE = 'application/x-cove-rail';

function readPayload(event: React.DragEvent): DragPayload | null {
  try {
    const raw = event.dataTransfer.getData(DRAG_TYPE);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<DragPayload>;
    if ((value.kind === 'guild' || value.kind === 'folder') && typeof value.id === 'string') {
      return { kind: value.kind, id: value.id } as DragPayload;
    }
  } catch {
    /* a drag from another app has no rail payload */
  }
  return null;
}

/** Where a server sits in the rail, for the menu labels and actions. */
function placeOf(layout: ServerLayout, guildId: string) {
  for (let itemIndex = 0; itemIndex < layout.items.length; itemIndex += 1) {
    const item = layout.items[itemIndex];
    if (item.type === 'guild') {
      if (item.id === guildId) return { itemIndex, folder: null as ServerFolder | null };
    } else {
      if (item.guildIds.includes(guildId)) return { itemIndex, folder: item };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ rail */

export function GuildRail() {
  const guilds = useApp((state) => state.guilds);
  const storedLayout = useApp((state) => state.serverLayout);
  const activeGuildId = useApp((state) => state.activeGuildId);
  const voiceChannelId = useApp((state) => state.voice.channelId);
  const view = useApp((state) => state.view);
  const dmBadge = useApp((state) => dmUnread(state) + incomingRequests(state));
  const home = view === 'dms' || view === 'friends';

  const layout = useMemo(() => normalizeServerLayout(storedLayout, guilds), [storedLayout, guilds]);
  const guildMap = useMemo(() => new Map(guilds.map((guild) => [guild.id, guild])), [guilds]);

  const railRef = useRef<HTMLElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const pressTimer = useRef<number | null>(null);
  const suppressClick = useRef(false);

  const [dragging, setDragging] = useState<DragPayload | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [openFolderId, setOpenFolderId] = useState<string | null>(null);
  const [popupAt, setPopupAt] = useState<{ left: number; top: number } | null>(null);

  const openFolder =
    openFolderId
      ? (layout.items.find(
          (item): item is ServerFolder => item.type === 'folder' && item.id === openFolderId,
        ) ?? null)
      : null;

  useEffect(() => {
    if (openFolderId && !openFolder) setOpenFolderId(null);
  }, [openFolderId, openFolder]);

  useEffect(() => {
    if (!menu && !openFolderId) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (menu && !target?.closest('[data-rail-menu]')) setMenu(null);
      if (
        openFolderId &&
        !target?.closest('[data-folder-popup]') &&
        !target?.closest(`[data-folder-trigger="${openFolderId}"]`)
      ) {
        setOpenFolderId(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenu(null);
      setOpenFolderId(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, openFolderId]);

  useEffect(
    () => () => {
      if (pressTimer.current) window.clearTimeout(pressTimer.current);
    },
    [],
  );

  function cancelPress() {
    if (pressTimer.current) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  }

  function beginPress(event: React.PointerEvent, open: (x: number, y: number) => void) {
    if (event.pointerType !== 'touch') return;
    const x = event.clientX;
    const y = event.clientY;
    cancelPress();
    pressTimer.current = window.setTimeout(() => {
      pressTimer.current = null;
      suppressClick.current = true;
      open(x, y);
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 800);
    }, 520);
  }

  function openFolderById(folderId: string, focusName = false) {
    const trigger = railRef.current?.querySelector<HTMLElement>(
      `[data-folder-trigger="${folderId}"]`,
    );
    const rect = trigger?.getBoundingClientRect();
    const railRect = railRef.current?.getBoundingClientRect();
    const leftEdge = rect?.left ?? railRect?.left ?? 0;
    const rightEdge = rect?.right ?? railRect?.right ?? 72;
    const topEdge = rect?.top ?? 76;
    const width = 272;
    let left = rightEdge + 10;
    if (left + width > window.innerWidth - 8) left = Math.max(8, leftEdge - width - 10);
    const top = Math.max(8, Math.min(topEdge - 8, window.innerHeight - 360));
    setPopupAt({ left, top });
    setOpenFolderId(folderId);
    if (focusName) {
      window.setTimeout(() => {
        nameInputRef.current?.focus();
        nameInputRef.current?.select();
      }, 40);
    }
  }

  function toggleFolder(folderId: string, trigger: HTMLElement) {
    setMenu(null);
    if (openFolderId === folderId) {
      setOpenFolderId(null);
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const width = 272;
    let left = rect.right + 10;
    if (left + width > window.innerWidth - 8) left = Math.max(8, rect.left - width - 10);
    const top = Math.max(8, Math.min(rect.top - 8, window.innerHeight - 360));
    setPopupAt({ left, top });
    setOpenFolderId(folderId);
  }

  function startDrag(event: React.DragEvent, payload: DragPayload) {
    event.dataTransfer.effectAllowed = 'move';
    try {
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload));
      event.dataTransfer.setData('text/plain', payload.id);
    } catch {
      /* some WebViews do not allow custom drag data */
    }
    setDragging(payload);
    setMenu(null);
  }

  function stopDrag() {
    setDragging(null);
    setDropKey(null);
  }

  function dropOnSlot(event: React.DragEvent, slotIndex: number) {
    event.preventDefault();
    event.stopPropagation();
    const payload = readPayload(event) ?? dragging;
    stopDrag();
    if (!payload) return;
    if (payload.kind === 'guild') {
      updateServerLayout(moveGuildToSlot(layout, payload.id, slotIndex, guilds));
    } else {
      updateServerLayout(moveFolderToSlot(layout, payload.id, slotIndex));
    }
  }

  function dropOnGuild(event: React.DragEvent, targetId: string) {
    event.preventDefault();
    event.stopPropagation();
    const payload = readPayload(event) ?? dragging;
    stopDrag();
    if (!payload || payload.kind !== 'guild' || payload.id === targetId) return;
    updateServerLayout(moveGuildOntoGuild(layout, payload.id, targetId, guilds));
  }

  function dropOnFolder(event: React.DragEvent, folderId: string) {
    event.preventDefault();
    event.stopPropagation();
    const payload = readPayload(event) ?? dragging;
    stopDrag();
    if (!payload || payload.kind !== 'guild') return;
    updateServerLayout(moveGuildToFolder(layout, payload.id, folderId, guilds));
  }

  const menuLeft = menu ? Math.max(8, Math.min(menu.x, window.innerWidth - 216)) : 8;
  const menuTop = menu ? Math.max(8, Math.min(menu.y, window.innerHeight - 300)) : 8;
  const menuMaxHeight = menu ? Math.max(140, window.innerHeight - menuTop - 8) : 280;

  function menuGuildActions(guild: Guild) {
    const place = placeOf(layout, guild.id);
    if (!place) return null;
    const otherFolders = layout.items.filter(
      (item): item is ServerFolder =>
        item.type === 'folder' && item.id !== place.folder?.id,
    );
    const inFolder = Boolean(place.folder);
    const folderLength = place.folder?.guildIds.length ?? layout.items.length;
    const position = inFolder
      ? (place.folder?.guildIds.indexOf(guild.id) ?? 0)
      : place.itemIndex;
    return (
      <>
        <div className="truncate px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          {guild.name}
        </div>
        {inFolder ? (
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => {
              updateServerLayout(shiftGuild(layout, guild.id, -1, guilds));
              setMenu(null);
            }}
            disabled={position <= 0}
          >
            Move up in folder
          </button>
        ) : (
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => {
              updateServerLayout(shiftGuild(layout, guild.id, -1, guilds));
              setMenu(null);
            }}
            disabled={position <= 0}
          >
            Move up
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          onClick={() => {
            updateServerLayout(shiftGuild(layout, guild.id, 1, guilds));
            setMenu(null);
          }}
          disabled={position >= folderLength - 1}
        >
          {inFolder ? 'Move down in folder' : 'Move down'}
        </button>
        {inFolder ? (
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => {
              updateServerLayout(removeGuildFromFolder(layout, guild.id, guilds));
              setMenu(null);
            }}
          >
            Remove from folder
          </button>
        ) : null}
        <div className="my-1 h-px bg-white/10" />
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          onClick={() => {
            const next = createFolderForGuild(layout, guild.id, guilds);
            updateServerLayout(next.layout);
            setMenu(null);
            if (next.folderId) openFolderById(next.folderId, true);
          }}
        >
          New folder with this server
        </button>
        {otherFolders.length > 0 ? (
          <>
            <div className="px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Move to folder
            </div>
            {otherFolders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                role="menuitem"
                className={MENU_ITEM}
                onClick={() => {
                  updateServerLayout(moveGuildToFolder(layout, guild.id, folder.id, guilds));
                  setMenu(null);
                }}
              >
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-[4px]"
                  style={{ backgroundColor: folder.color }}
                  aria-hidden="true"
                />
                <span className="truncate">{folder.name}</span>
              </button>
            ))}
          </>
        ) : null}
      </>
    );
  }

  function menuFolderActions(folder: ServerFolder) {
    const index = layout.items.findIndex((item) => item.id === folder.id);
    return (
      <>
        <div className="truncate px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          {folder.name}
        </div>
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          onClick={() => {
            setMenu(null);
            openFolderById(folder.id, true);
          }}
        >
          Rename or edit folder
        </button>
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          onClick={() => {
            updateServerLayout(shiftFolder(layout, folder.id, -1, guilds));
            setMenu(null);
          }}
          disabled={index <= 0}
        >
          Move up
        </button>
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          onClick={() => {
            updateServerLayout(shiftFolder(layout, folder.id, 1, guilds));
            setMenu(null);
          }}
          disabled={index >= layout.items.length - 1}
        >
          Move down
        </button>
        <div className="my-1 h-px bg-white/10" />
        <button
          type="button"
          role="menuitem"
          className={`${MENU_ITEM} text-rose-300 hover:bg-rose-500 hover:text-white`}
          onClick={() => {
            updateServerLayout(deleteFolder(layout, folder.id));
            setMenu(null);
            if (openFolderId === folder.id) setOpenFolderId(null);
          }}
        >
          <Trash2 size={14} /> Delete folder
        </button>
      </>
    );
  }

  const menuTitle =
    menu?.kind === 'guild'
      ? guildMap.get(menu.id)?.name
      : layout.items.find(
          (item): item is ServerFolder => item.type === 'folder' && item.id === menu?.id,
        )?.name;

  return (
    <nav
      ref={railRef}
      aria-label="Servers"
      className="flex h-full w-[72px] shrink-0 flex-col items-center bg-ink-900"
    >
      <div className="flex w-full shrink-0 flex-col items-center pt-2">
        <button
          type="button"
          onClick={openDms}
          className="group relative flex h-12 w-full items-center justify-center"
          title="Direct messages"
          aria-label="Direct messages"
        >
          <span
            className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
              home ? 'h-10' : 'h-0 group-hover:h-5'
            }`}
          />
          <span className="transition-transform duration-150 group-hover:scale-[1.03]">
            <Logo size={48} />
          </span>
          {dmBadge > 0 ? (
            <span className="absolute right-1 top-0 min-w-[18px] rounded-full border-[3px] border-ink-900 bg-[#f23f43] px-1 text-center text-[11px] font-bold leading-[16px] text-white">
              {dmBadge > 99 ? '99+' : dmBadge > 9 ? '9+' : dmBadge}
            </span>
          ) : null}
        </button>
      </div>

      <div className="my-2 h-0.5 w-8 shrink-0 rounded-full bg-ink-700" />

      <div className="rail-scroll flex w-full flex-1 flex-col items-center gap-2 overflow-y-auto pb-2">
        {layout.items.map((item, index) => (
          <Fragment key={`${item.type}:${item.id}`}>
            <RailSlot
              visible={Boolean(dragging)}
              active={dropKey === `slot:${index}`}
              onOver={() => setDropKey(`slot:${index}`)}
              onLeave={() => setDropKey((key) => (key === `slot:${index}` ? null : key))}
              onDrop={(event) => dropOnSlot(event, index)}
            />
            {item.type === 'guild' ? (
              <GuildIcon
                key={`guild:${item.id}`}
                guildId={item.id}
                guilds={guildMap}
                active={view === 'guild' && item.id === activeGuildId}
                voiceChannelId={voiceChannelId}
                dropActive={dropKey === `guild:${item.id}`}
                onOver={(event) => {
                  if (dragging?.kind !== 'guild') return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropKey(`guild:${item.id}`);
                }}
                onLeave={() => setDropKey((key) => (key === `guild:${item.id}` ? null : key))}
                onDrop={(event) => dropOnGuild(event, item.id)}
                onDragStart={(event) => startDrag(event, { kind: 'guild', id: item.id })}
                onDragEnd={stopDrag}
                onClick={() => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  openGuild(item.id);
                  setOpenFolderId(null);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (suppressClick.current) return;
                  setMenu({ kind: 'guild', id: item.id, x: event.clientX, y: event.clientY });
                  setOpenFolderId(null);
                }}
                onPointerDown={(event) => {
                  const guild = guildMap.get(item.id);
                  beginPress(event, (x, y) => {
                    setMenu({ kind: 'guild', id: guild?.id ?? item.id, x, y });
                    setOpenFolderId(null);
                  });
                }}
                onPointerUp={cancelPress}
                onPointerCancel={cancelPress}
                onPointerMove={cancelPress}
              />
            ) : (
              <FolderButton
                key={`folder:${item.id}`}
                folder={item}
                guilds={guildMap}
                open={openFolderId === item.id}
                dropActive={dropKey === `folder:${item.id}`}
                onOver={(event) => {
                  if (dragging?.kind !== 'guild') return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropKey(`folder:${item.id}`);
                }}
                onLeave={() => setDropKey((key) => (key === `folder:${item.id}` ? null : key))}
                onDrop={(event) => dropOnFolder(event, item.id)}
                onDragStart={(event) => startDrag(event, { kind: 'folder', id: item.id })}
                onDragEnd={stopDrag}
                onClick={(event) => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  toggleFolder(item.id, event.currentTarget);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (suppressClick.current) return;
                  setMenu({ kind: 'folder', id: item.id, x: event.clientX, y: event.clientY });
                  setOpenFolderId(null);
                }}
                onPointerDown={(event) =>
                  beginPress(event, (x, y) => {
                    setMenu({ kind: 'folder', id: item.id, x, y });
                    setOpenFolderId(null);
                  })
                }
                onPointerUp={cancelPress}
                onPointerCancel={cancelPress}
                onPointerMove={cancelPress}
              />
            )}
          </Fragment>
        ))}
        <RailSlot
          visible={Boolean(dragging) && layout.items.length > 0}
          active={dropKey === `slot:${layout.items.length}`}
          onOver={() => setDropKey(`slot:${layout.items.length}`)}
          onLeave={() =>
            setDropKey((key) => (key === `slot:${layout.items.length}` ? null : key))
          }
          onDrop={(event) => dropOnSlot(event, layout.items.length)}
        />

        <button
          type="button"
          onClick={() => openModal({ kind: 'create-guild' })}
          className="group relative flex h-12 w-full shrink-0 items-center justify-center"
          title="Create a server"
          aria-label="Create a server"
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-[16px] bg-ink-800 text-[#23a55a] transition-all duration-200 group-hover:rounded-[14px] group-hover:bg-[#23a55a] group-hover:text-white">
            <Plus size={24} />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openModal({ kind: 'join-invite' })}
          className="group relative flex h-12 w-full shrink-0 items-center justify-center"
          title="Join with an invite"
          aria-label="Join with an invite"
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-[16px] bg-ink-800 text-[#23a55a] transition-all duration-200 group-hover:rounded-[14px] group-hover:bg-[#23a55a] group-hover:text-white">
            <Compass size={24} />
          </span>
        </button>
      </div>

      {openFolder && popupAt
        ? createPortal(
            <FolderPopup
              key={openFolder.id}
              folder={openFolder}
              guildMap={guildMap}
              left={popupAt.left}
              top={popupAt.top}
              popupRef={popupRef}
              nameInputRef={nameInputRef}
              onClose={() => setOpenFolderId(null)}
              onRename={(name) => updateServerLayout(renameFolder(layout, openFolder.id, name))}
              onColor={(color) => updateServerLayout(setFolderColor(layout, openFolder.id, color))}
              onDelete={() => {
                updateServerLayout(deleteFolder(layout, openFolder.id));
                setOpenFolderId(null);
              }}
              onDragStart={(event, guildId) => startDrag(event, { kind: 'guild', id: guildId })}
              onDragEnd={stopDrag}
              onDropOnGuild={(event, targetId) => {
                const payload = readPayload(event) ?? dragging;
                if (!payload || payload.kind !== 'guild' || payload.id === targetId) return;
                updateServerLayout(moveGuildOntoGuild(layout, payload.id, targetId, guilds));
                stopDrag();
              }}
            />,
            document.body,
          )
        : null}

      {menu && menuTitle
        ? createPortal(
            <div
              role="menu"
              aria-label={`${menuTitle} options`}
              data-rail-menu
              className="fixed z-[90] w-52 overflow-y-auto rounded-lg border border-white/10 bg-[#232428] p-1.5 text-sm text-slate-200 shadow-2xl"
              style={{ left: menuLeft, top: menuTop, maxHeight: menuMaxHeight }}
            >
              {menu.kind === 'guild'
                ? menuGuildActions(guildMap.get(menu.id) as Guild)
                : menuFolderActions(
                    layout.items.find(
                      (item): item is ServerFolder =>
                        item.type === 'folder' && item.id === menu.id,
                    ) as ServerFolder,
                  )}
            </div>,
            document.body,
          )
        : null}
    </nav>
  );
}

const MENU_ITEM =
  'flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-[13px] text-slate-200 transition hover:bg-tide-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-slate-200';

/* -------------------------------------------------------------- rail slot */

function RailSlot({
  visible,
  active,
  onOver,
  onLeave,
  onDrop,
}: {
  visible: boolean;
  active: boolean;
  onOver: () => void;
  onLeave: () => void;
  onDrop: (event: React.DragEvent) => void;
}) {
  if (!visible) return null;
  return (
    <div
      aria-hidden="true"
      className="flex h-3 w-full shrink-0 items-center justify-center"
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        onOver();
      }}
      onDragLeave={onLeave}
      onDrop={onDrop}
    >
      <span
        className={`h-1 w-8 rounded-full transition-colors ${active ? 'bg-white' : 'bg-transparent'}`}
      />
    </div>
  );
}

/* ------------------------------------------------------------- guild icon */

function GuildIcon({
  guildId,
  guilds,
  active,
  voiceChannelId,
  dropActive,
  onOver,
  onLeave,
  onDrop,
  onDragStart,
  onDragEnd,
  onClick,
  onContextMenu,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onPointerMove,
}: {
  guildId: string;
  guilds: Map<string, Guild>;
  active: boolean;
  voiceChannelId: string | null;
  dropActive: boolean;
  onOver: (event: React.DragEvent) => void;
  onLeave: () => void;
  onDrop: (event: React.DragEvent) => void;
  onDragStart: (event: React.DragEvent) => void;
  onDragEnd: () => void;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerMove: () => void;
}) {
  const guild = guilds.get(guildId);
  const hasVoice = Boolean(
    guild && voiceChannelId && guild.channels.some((channel) => channel.id === voiceChannelId),
  );
  const unread = useApp((state) => {
    if (!guild) return 0;
    return guild.channels.reduce((total, channel) => {
      if (channel.type !== 'text' || channel.id === state.activeChannelId) return total;
      return total + unreadCount(state, channel.id);
    }, 0);
  });
  if (!guild) return null;

  return (
    <button
      type="button"
      draggable
      onClick={onClick}
      title={guild.name}
      aria-label={guild.name}
      data-guild-id={guild.id}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onOver}
      onDragLeave={onLeave}
      onDrop={onDrop}
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onPointerMove={onPointerMove}
      className={`group relative flex h-12 w-full shrink-0 items-center justify-center rounded-[16px] transition-transform ${
        dropActive ? 'scale-105 bg-white/10' : ''
      }`}
    >
      <span
        className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
          active ? 'h-10' : unread > 0 ? 'h-2 group-hover:h-5' : 'h-0 group-hover:h-5'
        }`}
      />
      <span
        className={`flex h-12 w-12 items-center justify-center overflow-hidden text-[15px] font-semibold text-white transition-all duration-200 ${
          active ? 'rounded-[14px]' : 'rounded-[16px] group-hover:rounded-[14px]'
        } ${dropActive ? 'ring-2 ring-white/70' : ''}`}
        style={{ background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)` }}
      >
        <GuildGlyph guild={guild} size={48} />
      </span>
      {hasVoice ? (
        <span className="absolute bottom-0 right-0.5 h-3 w-3 rounded-full bg-[#23a55a] ring-[3px] ring-ink-900" />
      ) : null}
    </button>
  );
}

function GuildGlyph({ guild, size }: { guild: Guild; size: number }) {
  const [failed, setFailed] = useState(false);
  const picture = guild.iconUrl && !failed ? guild.iconUrl : null;
  const textSize = size >= 40 ? 15 : size >= 28 ? 11 : 8;
  return (
    <>
      {picture ? (
        <img
          src={picture}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <span style={{ fontSize: `${textSize}px`, lineHeight: 1 }}>
          {guild.name.slice(0, 2).toUpperCase()}
        </span>
      )}
    </>
  );
}

/* ----------------------------------------------------------- folder button */

function FolderButton({
  folder,
  guilds,
  open,
  dropActive,
  onOver,
  onLeave,
  onDrop,
  onDragStart,
  onDragEnd,
  onClick,
  onContextMenu,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onPointerMove,
}: {
  folder: ServerFolder;
  guilds: Map<string, Guild>;
  open: boolean;
  dropActive: boolean;
  onOver: (event: React.DragEvent) => void;
  onLeave: () => void;
  onDrop: (event: React.DragEvent) => void;
  onDragStart: (event: React.DragEvent) => void;
  onDragEnd: () => void;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerMove: () => void;
}) {
  const members = folder.guildIds
    .map((id) => guilds.get(id))
    .filter((guild): guild is Guild => Boolean(guild));
  const unread = useApp((state) => {
    let total = 0;
    for (const guildId of folder.guildIds) {
      const guild = state.guilds.find((entry) => entry.id === guildId);
      if (!guild) continue;
      for (const channel of guild.channels) {
        if (channel.type === 'text' && channel.id !== state.activeChannelId) {
          total += unreadCount(state, channel.id);
        }
      }
    }
    return total;
  });
  if (members.length === 0) return null;
  const preview = members.slice(0, 4);
  return (
    <button
      type="button"
      draggable
      data-folder-trigger={folder.id}
      aria-label={`${folder.name} folder`}
      aria-expanded={open}
      title={`${folder.name} · ${members.length} ${members.length === 1 ? 'server' : 'servers'}`}
      onClick={onClick}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onOver}
      onDragLeave={onLeave}
      onDrop={onDrop}
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onPointerMove={onPointerMove}
      className={`group relative flex h-12 w-full shrink-0 items-center justify-center rounded-[16px] transition-transform ${
        dropActive ? 'scale-105 bg-white/10' : ''
      }`}
    >
      <span
        className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
          open ? 'h-10' : unread > 0 ? 'h-2 group-hover:h-5' : 'h-0 group-hover:h-5'
        }`}
      />
      <span
        className={`flex h-12 w-12 items-center justify-center rounded-[16px] transition-all duration-200 group-hover:rounded-[14px] ${
          dropActive ? 'ring-2 ring-white/70' : ''
        }`}
        style={{ backgroundColor: folder.color }}
      >
        <span
          className={`grid gap-[3px] ${
            preview.length === 1
              ? 'grid-cols-1'
              : preview.length === 2
                ? 'grid-cols-2'
                : 'grid-cols-2'
          }`}
        >
          {preview.map((guild) => (
            <span
              key={guild.id}
              className="flex h-5 w-5 items-center justify-center overflow-hidden rounded-[6px] font-semibold text-white"
              style={{
                background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)`,
              }}
            >
              <GuildGlyph guild={guild} size={20} />
            </span>
          ))}
        </span>
      </span>
    </button>
  );
}

/* ----------------------------------------------------------- folder popup */

function FolderPopup({
  folder,
  guildMap,
  left,
  top,
  popupRef,
  nameInputRef,
  onClose,
  onRename,
  onColor,
  onDelete,
  onDragStart,
  onDragEnd,
  onDropOnGuild,
}: {
  folder: ServerFolder;
  guildMap: Map<string, Guild>;
  left: number;
  top: number;
  popupRef: { current: HTMLDivElement | null };
  nameInputRef: { current: HTMLInputElement | null };
  onClose: () => void;
  onRename: (name: string) => void;
  onColor: (color: string) => void;
  onDelete: () => void;
  onDragStart: (event: React.DragEvent, guildId: string) => void;
  onDragEnd: () => void;
  onDropOnGuild: (event: React.DragEvent, targetId: string) => void;
}) {
  const [name, setName] = useState(folder.name);
  const [overId, setOverId] = useState<string | null>(null);
  const cancelRef = useRef(false);

  useEffect(() => {
    setName(folder.name);
  }, [folder.name]);

  function commitName() {
    if (cancelRef.current) {
      cancelRef.current = false;
      setName(folder.name);
      return;
    }
    const clean = name.trim().slice(0, 36) || 'Folder';
    setName(clean);
    if (clean !== folder.name) onRename(clean);
  }

  const members = folder.guildIds
    .map((id) => guildMap.get(id))
    .filter((guild): guild is Guild => Boolean(guild));

  return (
    <div
      ref={popupRef}
      role="dialog"
      aria-label={`${folder.name} folder`}
      data-folder-popup
      className="fixed z-[80] w-[272px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl border border-white/10 bg-[#232428] p-3 text-slate-200 shadow-2xl"
      style={{ left, top, maxHeight: `calc(100dvh - ${top + 8}px)` }}
    >
      <div className="flex items-center gap-1.5">
        <input
          ref={nameInputRef}
          aria-label="Folder name"
          value={name}
          maxLength={36}
          onChange={(event) => {
            cancelRef.current = false;
            setName(event.target.value);
          }}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              cancelRef.current = false;
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              cancelRef.current = true;
              setName(folder.name);
              event.currentTarget.blur();
              onClose();
            }
          }}
          className="min-w-0 flex-1 rounded-[4px] border border-transparent bg-ink-900 px-2 py-1.5 text-[14px] font-semibold text-white outline-none transition focus:border-tide-400"
        />
        <button
          type="button"
          onClick={onDelete}
          title="Delete folder"
          aria-label="Delete folder"
          className="rounded p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-rose-300"
        >
          <Trash2 size={16} />
        </button>
        <button
          type="button"
          onClick={onClose}
          title="Close folder"
          aria-label="Close folder"
          className="rounded p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-white"
        >
          <X size={16} />
        </button>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5">
        {FOLDER_COLORS.map((color, index) => (
          <button
            key={color}
            type="button"
            onClick={() => onColor(color)}
            title={`Folder colour ${index + 1}`}
            aria-label={`Folder colour ${index + 1}`}
            aria-pressed={folder.color === color}
            className="flex h-6 w-6 items-center justify-center rounded-full ring-offset-2 ring-offset-[#232428] transition hover:scale-110"
            style={{ backgroundColor: color }}
          >
            {folder.color === color ? <Check size={13} strokeWidth={3} className="text-white" /> : null}
          </button>
        ))}
      </div>

      <div className="my-3 h-px bg-white/10" />

      <div className="grid grid-cols-4 gap-2">
        {members.map((guild) => (
          <button
            key={guild.id}
            type="button"
            draggable
            title={guild.name}
            aria-label={guild.name}
            data-popup-guild-id={guild.id}
            onClick={() => {
              openGuild(guild.id);
              onClose();
            }}
            onDragStart={(event) => onDragStart(event, guild.id)}
            onDragEnd={() => {
              setOverId(null);
              onDragEnd();
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setOverId(guild.id);
            }}
            onDragLeave={() => setOverId((current) => (current === guild.id ? null : current))}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setOverId(null);
              onDropOnGuild(event, guild.id);
            }}
            className={`flex h-11 w-11 items-center justify-center overflow-hidden rounded-[14px] text-[13px] font-semibold text-white transition ${
              overId === guild.id ? 'ring-2 ring-white/80' : 'hover:ring-2 hover:ring-white/35'
            }`}
            style={{
              background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)`,
            }}
          >
            <GuildGlyph guild={guild} size={44} />
          </button>
        ))}
      </div>

      <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
        Drag servers here to add them. Drag a server icon onto another in the rail to make a new
        folder. Long-press or right-click a server for more.
      </p>
    </div>
  );
}
