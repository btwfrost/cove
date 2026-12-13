import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Paperclip, Send, X } from 'lucide-react';
import { api } from '../../lib/api';
import { sendDmGif, sendDmMessage } from '../../lib/chat';
import { toast, useApp } from '../../lib/store';
import { prepareImage } from '../../lib/image';
import type { User } from '../../lib/types';
import { GifPicker } from '../chat/gifPicker';
import {
  MentionMenu,
  filterMentions,
  insertMention,
  mentionAt,
  type MentionPerson,
  type MentionState,
} from '../chat/mentionMenu';
import { NO_TYPERS } from './shared';

/** The message box in a direct message: words, one picture, send. */
export function DmComposer({ dmId, peer }: { dmId: string; peer: User }) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [media, setMedia] = useState<{
    id: string;
    url: string;
    type: 'image' | 'video' | 'file';
    name?: string;
    size?: number;
  } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [mention, setMention] = useState<MentionState>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);
  const people = useMemo<MentionPerson[]>(
    () => [{ id: peer.id, username: peer.username, displayName: peer.displayName }],
    [peer],
  );
  const suggestions = useMemo(
    () => (mention ? filterMentions(people, mention.query) : []),
    [mention, people],
  );

  const typers = useApp((state) => state.typing[dmId] ?? NO_TYPERS);

  useEffect(() => {
    setValue('');
    setMedia(null);
    setMention(null);
    textareaRef.current?.focus();
  }, [dmId]);

  async function attach(file: File | undefined) {
    if (!file) return;
    const image = file.type.startsWith('image/');
    const video = file.type === 'video/mp4' || file.type === 'video/webm';
    if (image && file.size > 10 * 1024 * 1024) {
      toast('That picture is too large. Keep it under 10 MB.', 'error');
      return;
    }
    if (video && file.size > 8 * 1024 * 1024) {
      toast('That video is too large. Keep it under 8 MB.', 'error');
      return;
    }
    if (!image && !video && file.size > 10 * 1024 * 1024) {
      toast('That file is too large. Keep it under 10 MB.', 'error');
      return;
    }
    setUploading(true);
    try {
      if (image) {
        // The browser fits a large picture to a chat size before it is sent.
        const upload = await prepareImage(file, 'message');
        const { media: uploaded } = await api.uploadImage(upload, 'message');
        setMedia({ ...uploaded, type: 'image', name: file.name, size: upload.size });
      } else if (video) {
        const { media: uploaded } = await api.uploadImage(file, 'video');
        setMedia({ ...uploaded, type: 'video', name: file.name, size: file.size });
      } else {
        const { media: uploaded } = await api.uploadFile(file);
        setMedia({
          ...uploaded,
          type: 'file',
          name: uploaded.name ?? file.name,
          size: uploaded.size ?? file.size,
        });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not upload that file.', 'error');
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

  function pickMention(person: MentionPerson) {
    if (!mention) return;
    insertMention(textareaRef.current, value, mention, person.username, setValue);
    setMention(null);
    setMentionIndex(0);
    requestAnimationFrame(autoGrow);
  }

  function updateMention(node: HTMLTextAreaElement) {
    setMention(mentionAt(node.value, node.selectionStart ?? node.value.length));
    setMentionIndex(0);
  }

  async function submit() {
    const content = value.trim();
    if ((!content && !media) || sending || uploading) return;
    setSending(true);
    // Keep the words when the send is refused.
    const sent = await sendDmMessage(dmId, content, media);
    if (sent) {
      setValue('');
      setMedia(null);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div className="relative shrink-0 px-3 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-1 sm:px-5 sm:pb-4">
      {suggestions.length > 0 ? (
        <MentionMenu people={suggestions} active={mentionIndex} onPick={pickMention} />
      ) : null}
      <div className="flex h-5 items-center gap-1.5 px-1 text-[11px] text-slate-400">
        {typing.length > 0 ? <span>{peer.displayName} is typing…</span> : null}
      </div>
      {media || uploading ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-ink-650 bg-ink-750/80 px-2.5 py-1.5">
          {media ? (
            media.type === 'file' ? (
              <span className="flex h-10 w-10 items-center justify-center rounded-lg border border-ink-600 bg-ink-900 text-slate-400">
                <FileText size={16} />
              </span>
            ) : media.type === 'video' ? (
              <video
                src={media.url}
                muted
                className="h-10 w-14 rounded-lg border border-ink-600 object-cover"
              />
            ) : (
              <img
                src={media.url}
                alt="Picture ready to send"
                className="h-10 w-10 rounded-lg border border-ink-600 object-cover"
              />
            )
          ) : (
            <span className="text-[11px] text-slate-400">Uploading…</span>
          )}
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
            {media
              ? media.type === 'file'
                ? `${media.name || 'File'} ready. Add words or press send.`
                : 'Picture ready. Add words or press send.'
              : ''}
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
      <div className="flex items-end gap-2 rounded-2xl border border-white/[0.045] bg-ink-800/50 px-3 py-2">
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          onChange={(event) => void attach(event.target.files?.[0])}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Send a picture, a video or a file"
          aria-label="Send a picture, a video or a file"
          className="mb-0.5 rounded-lg p-1.5 text-slate-500 transition hover:bg-ink-650 hover:text-white disabled:opacity-50"
        >
          <Paperclip size={17} />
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
                // The GIF goes out as a picture at once, not as a link in the box.
                setGifOpen(false);
                void sendDmGif(dmId, url);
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
            updateMention(event.target);
            autoGrow();
            const time = Date.now();
            if (time - typingAt.current > 3500) {
              typingAt.current = time;
              void api.dmTyping(dmId).catch(() => undefined);
            }
          }}
          onBlur={() => window.setTimeout(() => setMention(null), 120)}
          onKeyDown={(event) => {
            if (suggestions.length > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setMentionIndex((index) => (index + 1) % suggestions.length);
                return;
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                setMentionIndex((index) => (index - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                pickMention(suggestions[mentionIndex] ?? suggestions[0]);
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                setMention(null);
                return;
              }
            }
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
          className="mb-0.5 min-h-[40px] min-w-[40px] rounded-xl p-2.5 text-ink-900 transition disabled:cursor-not-allowed disabled:bg-ink-600 disabled:text-slate-500 sm:p-2"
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
