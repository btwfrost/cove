import { useEffect, useRef, useState } from 'react';
import { Music } from 'lucide-react';
import { send } from '../../lib/socket';
import { useApp } from '../../lib/store';
import type { GuildSound } from '../../lib/types';

const NO_SOUNDS: GuildSound[] = [];

/** A small picker for the sounds of the voice room's server, for a stage or dock. */
export function SoundboardButton({
  channelId,
  compact = false,
}: {
  channelId: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  // The sound belongs to the server that owns the voice room, not the server
  // that happens to be open. A member can switch text channels while in a call.
  const sounds = useApp((state) => {
    for (const guild of state.guilds) {
      if (guild.channels.some((channel) => channel.id === channelId)) {
        return guild.sounds ?? NO_SOUNDS;
      }
    }
    return NO_SOUNDS;
  });

  useEffect(() => {
    setOpen(false);
  }, [channelId]);

  useEffect(() => {
    if (!open) return;
    function onDown(event: PointerEvent) {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (sounds.length === 0) return null;

  function play(sound: GuildSound) {
    send({ type: 'voice:soundboard', channelId, soundId: sound.id });
    setOpen(false);
  }

  return (
    <div ref={boxRef} className="relative">
      {compact ? (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          title="Soundboard"
          aria-label="Soundboard"
          aria-expanded={open}
          className="rounded p-1.5 text-[#b5bac1] transition hover:bg-ink-750/60 hover:text-white"
        >
          <Music size={15} />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          title="Soundboard"
          aria-label="Soundboard"
          aria-expanded={open}
          className="flex items-center gap-2 rounded-lg bg-ink-700 px-4 py-2 text-[14px] font-semibold text-[#dbdee1] transition hover:bg-ink-650"
        >
          <Music size={16} /> Soundboard
        </button>
      )}
      {open ? (
        <div
          role="menu"
          aria-label="Soundboard sounds"
          className={`absolute z-40 max-h-64 w-60 overflow-y-auto rounded-lg border border-ink-700 bg-ink-800 p-2 shadow-panel ${
            compact ? 'bottom-9 left-0' : 'bottom-12 left-1/2 -translate-x-1/2'
          }`}
        >
          {sounds.map((sound) => (
            <button
              key={sound.id}
              type="button"
              role="menuitem"
              onClick={() => play(sound)}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-slate-200 transition hover:bg-ink-650"
            >
              <Music size={13} className="shrink-0 text-tide-300" />
              <span className="truncate">{sound.name}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
