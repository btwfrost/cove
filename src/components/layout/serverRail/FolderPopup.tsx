import { useEffect, useRef, useState } from 'react';
import { Check, Trash2, X } from 'lucide-react';
import { useDialogFocus } from '../../../lib/dialogFocus';
import { openGuild } from '../../../lib/store';
import { FOLDER_COLORS, MAX_FOLDER_NAME, cleanFolderName } from '../../../lib/serverLayout';
import type { Guild } from '../../../lib/types';
import { GuildGlyph } from './RailItems';
import type { FolderPopupProps } from './types';

export function FolderPopup({
  folder,
  guildMap,
  left,
  top,
  popupRef,
  nameInputRef,
  selectName = false,
  onClose,
  onRename,
  onColor,
  onDelete,
  onDragStart,
  onDragEnd,
  onDropOnGuild,
}: FolderPopupProps) {
  const [name, setName] = useState(folder.name);
  const [overId, setOverId] = useState<string | null>(null);
  const cancelRef = useRef(false);

  function cancelAndClose() {
    cancelRef.current = true;
    setName(folder.name);
    onClose();
  }

  useDialogFocus(popupRef, {
    onEscape: cancelAndClose,
    initialFocus: () => {
      if (window.matchMedia('(pointer: coarse)').matches) return popupRef.current;
      const input = nameInputRef.current;
      if (!input) return popupRef.current;
      if (selectName) input.select();
      return input;
    },
    returnFocus: () =>
      document.querySelector<HTMLElement>(`[data-folder-trigger="${folder.id}"]`),
  });

  useEffect(() => {
    setName(folder.name);
  }, [folder.name]);

  function commitName() {
    if (cancelRef.current) {
      cancelRef.current = false;
      setName(folder.name);
      return;
    }
    const clean = cleanFolderName(name);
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
      aria-modal="true"
      aria-label={`${folder.name} folder`}
      tabIndex={-1}
      data-folder-popup
      className="fixed z-[80] w-[272px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl border border-white/10 bg-[#232428] p-3 text-slate-200 shadow-2xl"
      style={{ left, top, maxHeight: `calc(100dvh - ${top + 8}px)` }}
    >
      <div className="flex items-center gap-1.5">
        <input
          ref={nameInputRef}
          aria-label="Folder name"
          value={name}
          maxLength={MAX_FOLDER_NAME}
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
