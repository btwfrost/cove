import { FileText, Smile, X } from 'lucide-react';
import { EmojiPicker } from './emojiPicker';
import { GifPicker } from './gifPicker';
import type { ComposerAttachment } from './useAttachments';

export function DropOverlay({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-tide-300/70 bg-ink-800/95 text-[15px] font-medium text-tide-100">
      Drop files to attach them
    </div>
  );
}

export function AttachmentChips({
  media,
  uploading,
  showUploading = false,
  onRemove,
}: {
  media: ComposerAttachment[];
  uploading: boolean;
  showUploading?: boolean;
  onRemove: (index: number) => void;
}) {
  if (media.length === 0 && !(showUploading && uploading)) return null;
  return (
    <div className="mb-1.5 flex flex-wrap gap-1.5">
      {media.map((file, index) => (
        <div
          key={file.id}
          className="flex max-w-[220px] items-center gap-2 rounded-lg border border-ink-600 bg-ink-750 px-2 py-1.5 text-[12px] text-[#dbdee1]"
        >
          {file.type === 'video' ? (
            <video src={file.url} muted className="h-8 w-12 shrink-0 rounded object-cover" />
          ) : file.type === 'file' ? (
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-ink-900 text-ink-400">
              <FileText size={15} />
            </span>
          ) : (
            <img src={file.url} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
          )}
          <span className="min-w-0 truncate">{file.name || 'File'}</span>
          <button
            type="button"
            onClick={() => onRemove(index)}
            title={`Remove ${file.name || 'the file'}`}
            aria-label={`Remove ${file.name || 'the file'}`}
            className="shrink-0 rounded p-0.5 text-ink-400 transition hover:text-white"
          >
            <X size={13} />
          </button>
        </div>
      ))}
      {showUploading && uploading ? (
        <span className="px-1 text-[11px] text-ink-400">Uploading…</span>
      ) : null}
    </div>
  );
}

export function GifButton({
  open,
  setOpen,
  onPick,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  onPick: (url: string) => void;
}) {
  return (
    <div className="relative mb-0.5 shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        title="Search for a GIF"
        aria-label="Search for a GIF"
        aria-expanded={open}
        className="flex h-8 items-center rounded px-1.5 text-[11px] font-bold tracking-wide text-ink-400 transition hover:bg-ink-650 hover:text-white"
      >
        GIF
      </button>
      {open ? (
        <GifPicker
          onPick={(url) => {
            // The GIF goes out as a picture at once, not as a link in the box.
            setOpen(false);
            onPick(url);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

export function EmojiButton({
  open,
  setOpen,
  onPick,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  onPick: (emoji: string) => void;
}) {
  return (
    <div className="relative mb-0.5 shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        title="Emoji"
        aria-label="Emoji"
        aria-expanded={open}
        className="flex h-8 w-8 items-center justify-center rounded p-1.5 text-ink-400 transition hover:bg-ink-650 hover:text-white"
      >
        <Smile size={20} />
      </button>
      {open ? (
        <EmojiPicker
          onPick={(emoji) => {
            onPick(emoji);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
