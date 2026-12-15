import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { Compass, Plus } from 'lucide-react';
import {
  dmUnread,
  incomingRequests,
  openDms,
  openGuild,
  openModal,
  updateServerLayout,
  useApp,
} from '../../lib/store';
import type { Guild, ServerFolder } from '../../lib/types';
import {
  deleteFolder,
  moveFolderToSlot,
  moveGuildOntoGuild,
  moveGuildToFolder,
  moveGuildToSlot,
  normalizeServerLayout,
  renameFolder,
  setFolderColor,
} from '../../lib/serverLayout';
import { Logo } from '../ui';
import { beginDrag, readDragPayload, type DragPayload } from './serverRail/drag';
import { FolderPopup } from './serverRail/FolderPopup';
import { RailMenu, type RailMenuState } from './serverRail/RailMenu';
import { FolderButton, GuildIcon, RailSlot } from './serverRail/RailItems';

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
  const [menu, setMenu] = useState<RailMenuState | null>(null);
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

  function placePopup(trigger: HTMLElement | null) {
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
  }

  function openFolderById(folderId: string, focusName = false) {
    const trigger = railRef.current?.querySelector<HTMLElement>(
      `[data-folder-trigger="${folderId}"]`,
    );
    placePopup(trigger ?? null);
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
    placePopup(trigger);
    setOpenFolderId(folderId);
  }

  function startDrag(event: React.DragEvent, payload: DragPayload) {
    beginDrag(event, payload);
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
    const payload = readDragPayload(event) ?? dragging;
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
    const payload = readDragPayload(event) ?? dragging;
    stopDrag();
    if (!payload || payload.kind !== 'guild' || payload.id === targetId) return;
    updateServerLayout(moveGuildOntoGuild(layout, payload.id, targetId, guilds));
  }

  function dropOnFolder(event: React.DragEvent, folderId: string) {
    event.preventDefault();
    event.stopPropagation();
    const payload = readDragPayload(event) ?? dragging;
    stopDrag();
    if (!payload || payload.kind !== 'guild') return;
    updateServerLayout(moveGuildToFolder(layout, payload.id, folderId, guilds));
  }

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
              slotIndex={index}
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
          slotIndex={layout.items.length}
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
              guildMap={guildMap as Map<string, Guild>}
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
              onDropOnGuild={dropOnGuild}
            />,
            document.body,
          )
        : null}

      {menu ? (
        <RailMenu
          menu={menu}
          layout={layout}
          guilds={guilds}
          guildMap={guildMap as Map<string, Guild>}
          onClose={() => setMenu(null)}
          onEditFolder={(folderId, focusName) => openFolderById(folderId, focusName)}
        />
      ) : null}
    </nav>
  );
}
