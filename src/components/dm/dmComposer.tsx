import { useEffect, useRef, useState } from 'react';
import { ImagePlus, Send, X } from 'lucide-react';
import { api } from '../../lib/api';
import { sendDmMessage } from '../../lib/chat';
import { toast, useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { GifPicker } from '../chat/gifPicker';
import { NO_TYPERS } from './shared';

/** The message box in a direct message: words, one picture, send. */
export function DmComposer({ dmId, peer }: { dmId: string; peer: User }) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [media, setMedia] = useState<{ id: string; url: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);

  const typers = useApp((state) => state.typing[dmId] ?? NO_TYPERS);

  useEffect(() => {
    setValue('');
    setMedia(null);
    textareaRef.current?.focus();
  }, [dmId]);

  async function attach(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast('Pick a PNG, JPEG, WebP or GIF picture.', 'error');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast('That picture is too large. Keep it under 2 MB.', 'error');
      return;
    }
    setUploading(true);
    try {
      const { media: uploaded } = await api.uploadImage(file, 'message');
      setMedia(uploaded);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not upload that picture.', 'error');
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  }

  const typing = typers.filter((entry) => entry.until > Date.now());

  function autoGrow() {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }

  async function submit() {
    const content = value.trim();
    if ((!content && !media) || sending || uploading) return;
    setSending(true);
    // Keep the words when the send is refused.
    const sent = await sendDmMessage(dmId, content, media?.id ?? null);
    if (sent) {
      setValue('');
      setMedia(null);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div className="shrink-0 px-3 pb-4 pt-1 sm:px-5">
      <div className="flex h-5 items-center gap-1.5 px-1 text-[11px] text-slate-400">
        {typing.length > 0 ? <span>{peer.displayName} is typing…</span> : null}
      </div>
      {media || uploading ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-ink-650 bg-ink-750/80 px-2.5 py-1.5">
          {media ? (
            <img
              src={media.url}
              alt="Picture ready to send"
              className="h-10 w-10 rounded-lg border border-ink-600 object-cover"
            />
          ) : (
            <span className="text-[11px] text-slate-400">Uploading…</span>
          )}
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
            {media ? 'Picture ready. Add words or press send.' : ''}
          </span>
          {media ? (
            <button
              type="button"
              onClick={() => setMedia(null)}
              title="Remove the picture"
              aria-label="Remove the picture"
              className="rounded p-0.5 text-slate-500 transition hover:bg-ink-650 hover:text-white"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex items-end gap-2 rounded-2xl border border-ink-650 bg-ink-750/80 px-3 py-2 transition focus-within:border-tide-500/40">
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => void attach(event.target.files?.[0])}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Send a picture"
          aria-label="Send a picture"
          className="mb-0.5 rounded-lg p-1.5 text-slate-500 transition hover:bg-ink-650 hover:text-white disabled:opacity-50"
        >
          <ImagePlus size={17} />
        </button>
        <div className="relative mb-0.5 shrink-0">
          <button
            type="button"
            onClick={() => setGifOpen((open) => !open)}
            title="Search for a GIF"
            aria-label="Search for a GIF"
            aria-expanded={gifOpen}
            className="rounded-lg px-1 py-1.5 text-[10px] font-bold tracking-wide text-slate-500 transition hover:bg-ink-650 hover:text-white"
          >
            GIF
          </button>
          {gifOpen ? (
            <GifPicker
              onPick={(url) => {
                // A GIF link gets a space before it and after it, so the draft stays readable.
                const caret = textareaRef.current?.selectionStart ?? value.length;
                const needsSpace = caret > 0 && !/\s/.test(value[caret - 1] ?? '');
                setValue(`${value.slice(0, caret)}${needsSpace ? ' ' : ''}${url} ${value.slice(caret)}`);
                setGifOpen(false);
                textareaRef.current?.focus();
              }}
              onClose={() => setGifOpen(false)}
            />
          ) : null}
        </div>
        <textarea
          ref={textareaRef}
          value={value}
          rows={1}
          onChange={(event) => {
            setValue(event.target.value);
            autoGrow();
            const time = Date.now();
            if (time - typingAt.current > 3500) {
              typingAt.current = time;
              void api.dmTyping(dmId).catch(() => undefined);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={`Message ${peer.displayName}`}
          maxLength={4000}
          className="max-h-[200px] min-h-[26px] flex-1 resize-none bg-transparent py-1 text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={(!value.trim() && !media) || sending || uploading}
          className="mb-0.5 rounded-xl p-2 text-ink-900 transition disabled:cursor-not-allowed disabled:bg-ink-600 disabled:text-slate-500"
          style={{ background: 'var(--accent)' }}
          title="Send"
        >
          <Send size={16} />
        </button>
      </div>
      <div className="mt-1 flex justify-between px-1 text-[10px] text-slate-600">
        <span>Enter sends · Shift + Enter adds a line</span>
        {value.length > 3600 ? <span>{value.length} / 4000</span> : null}
      </div>
    </div>
  );
}
