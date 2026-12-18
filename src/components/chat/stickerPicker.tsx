import { useEffect, useRef, useState } from 'react';
import { Sticker } from 'lucide-react';
import { api } from '../../lib/api';
import { replaceMessage } from '../../lib/chat';
import { guildById, toast, useApp } from '../../lib/store';
import type { GuildSticker } from '../../lib/types';

const NO_STICKERS: GuildSticker[] = [];

/** The server sticker picker beside the message box. One click sends the sticker. */
export function StickerButton({ channelId }: { channelId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const stickers = useApp(
    (state) => guildById(state, state.activeGuildId)?.stickers ?? NO_STICKERS,
  );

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

  if (stickers.length === 0) return null;

  async function sendSticker(sticker: GuildSticker) {
    if (busy) return;
    setBusy(true);
    try {
      const { message } = await api.sendSticker(channelId, sticker.id);
      replaceMessage(message);
      setOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send that sticker.', 'error');
    }
    setBusy(false);
  }

  return (
    <div ref={boxRef} className="relative mb-0.5 shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        title="Stickers"
        aria-label="Stickers"
        aria-expanded={open}
        className="flex h-8 w-8 items-center justify-center rounded p-1.5 text-ink-400 transition hover:bg-ink-650 hover:text-white"
      >
        <Sticker size={19} />
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Sticker picker"
          className="absolute bottom-11 right-0 z-30 w-72 rounded-lg border border-ink-700 bg-ink-800 p-2 shadow-panel"
        >
          <p className="px-1 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
            Server stickers
          </p>
          <div className="grid max-h-[240px] grid-cols-3 gap-1.5 overflow-y-auto">
            {stickers.map((sticker) => (
              <button
                key={sticker.id}
                type="button"
                disabled={busy}
                onClick={() => void sendSticker(sticker)}
                title={sticker.name}
                aria-label={`Send ${sticker.name}`}
                className="flex flex-col items-center gap-1 rounded-lg p-2 transition hover:bg-ink-650 disabled:opacity-50"
              >
                <img
                  src={sticker.url}
                  alt=""
                  loading="lazy"
                  className="h-16 w-16 object-contain"
                />
                <span className="max-w-full truncate text-[10px] text-slate-400">
                  {sticker.name}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
