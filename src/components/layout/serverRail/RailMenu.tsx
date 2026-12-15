import { createPortal } from 'react-dom';
import { Trash2 } from 'lucide-react';
import { updateServerLayout } from '../../../lib/store';
import {
  createFolderForGuild,
  deleteFolder,
  findGuildPlace,
  moveGuildToFolder,
  removeGuildFromFolder,
  shiftFolder,
  shiftGuild,
} from '../../../lib/serverLayout';
import type { Guild, ServerFolder, ServerLayout } from '../../../lib/types';

export type RailMenuState = { x: number; y: number } & (
  | { kind: 'guild'; id: string }
  | { kind: 'folder'; id: string }
);

const MENU_ITEM =
  'flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-[13px] text-slate-200 transition hover:bg-tide-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-slate-200';

export function RailMenu({
  menu,
  layout,
  guilds,
  guildMap,
  onClose,
  onEditFolder,
}: {
  menu: RailMenuState;
  layout: ServerLayout;
  guilds: Guild[];
  guildMap: Map<string, Guild>;
  onClose: () => void;
  onEditFolder: (folderId: string, focusName?: boolean) => void;
}) {
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 216));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 300));
  const maxHeight = Math.max(140, window.innerHeight - top - 8);
  const guild = menu.kind === 'guild' ? guildMap.get(menu.id) : undefined;
  const folder =
    menu.kind === 'folder'
      ? layout.items.find(
          (item): item is ServerFolder => item.type === 'folder' && item.id === menu.id,
        )
      : undefined;
  const title = guild?.name ?? folder?.name;
  if (!title) return null;

  return createPortal(
    <div
      role="menu"
      aria-label={`${title} options`}
      data-rail-menu
      className="fixed z-[90] w-52 overflow-y-auto rounded-lg border border-white/10 bg-[#232428] p-1.5 text-sm text-slate-200 shadow-2xl"
      style={{ left, top, maxHeight }}
    >
      {guild ? (
        <GuildMenu
          guild={guild}
          layout={layout}
          guilds={guilds}
          onClose={onClose}
          onEditFolder={onEditFolder}
        />
      ) : folder ? (
        <FolderMenu folder={folder} layout={layout} guilds={guilds} onClose={onClose} onEditFolder={onEditFolder} />
      ) : null}
    </div>,
    document.body,
  );
}

function GuildMenu({
  guild,
  layout,
  guilds,
  onClose,
  onEditFolder,
}: {
  guild: Guild;
  layout: ServerLayout;
  guilds: Guild[];
  onClose: () => void;
  onEditFolder: (folderId: string, focusName?: boolean) => void;
}) {
  const place = findGuildPlace(layout, guild.id);
  if (!place) return null;
  const otherFolders = layout.items.filter(
    (item): item is ServerFolder => item.type === 'folder' && item.id !== place.folder?.id,
  );
  const inFolder = Boolean(place.folder);
  const folderLength = place.folder?.guildIds.length ?? layout.items.length;
  const position = inFolder ? (place.folder?.guildIds.indexOf(guild.id) ?? 0) : place.itemIndex;

  return (
    <>
      <div className="truncate px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        {guild.name}
      </div>
      <button
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        onClick={() => {
          updateServerLayout(shiftGuild(layout, guild.id, -1, guilds));
          onClose();
        }}
        disabled={position <= 0}
      >
        {inFolder ? 'Move up in folder' : 'Move up'}
      </button>
      <button
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        onClick={() => {
          updateServerLayout(shiftGuild(layout, guild.id, 1, guilds));
          onClose();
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
            onClose();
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
          onClose();
          if (next.folderId) onEditFolder(next.folderId, true);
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
                onClose();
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

function FolderMenu({
  folder,
  layout,
  guilds,
  onClose,
  onEditFolder,
}: {
  folder: ServerFolder;
  layout: ServerLayout;
  guilds: Guild[];
  onClose: () => void;
  onEditFolder: (folderId: string, focusName?: boolean) => void;
}) {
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
          onClose();
          onEditFolder(folder.id, true);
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
          onClose();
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
          onClose();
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
          onClose();
        }}
      >
        <Trash2 size={14} /> Delete folder
      </button>
    </>
  );
}
