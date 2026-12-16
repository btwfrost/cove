import { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, FileText, Plus, Send, Smile, X } from 'lucide-react';
import { api } from '../../lib/api';
import { sendDmGif, sendDmMessage } from '../../lib/chat';
import { useDraft } from '../../lib/drafts';
import { openModal, toast, useApp } from '../../lib/store';
import { prepareImage } from '../../lib/image';
import { useMediaQuery } from '../../lib/useMediaQuery';
import type { DirectMessage } from '../../lib/types';
import { EmojiPicker } from '../chat/emojiPicker';
import { GifPicker } from '../chat/gifPicker';
import {
  MentionMenu,
  filterMentions,
  insertMention,
  mentionAt,
  type MentionPerson,
  type MentionState,
} from '../chat/mentionMenu';
import { NO_TYPERS, dmTitle } from './shared';

/** The message box in a direct message: words, files, emoji, GIFs. */
export function DmComposer({ dmId, dm }: { dmId: string; dm: DirectMessage }) {
  const me = useApp((state) => state.user);
  const peer = dm.peer;
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [media, setMedia] = useState<
    { id: string; url: string; type: 'image' | 'video' | 'file'; name?: string; size?: number }[]
  >([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const attaching = useRef(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [mention, setMention] = useState<MentionState>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);
  const narrow = useMediaQuery('(max-width: 359px)');
  const people = useMemo<MentionPerson[]>(() => {
    if (dm.isGroup) {
      return (dm.members ?? [])
        .filter((member) => member.id !== me?.id)
        .map((member) => ({
          id: member.id,
          username: member.username,
          displayName: member.displayName,
        }));
    }
    return peer
      ? [{ id: peer.id, username: peer.username, displayName: peer.displayName }]
      : [];
  }, [dm, me?.id, peer]);
  const suggestions = useMemo(
    () => (mention ? filterMentions(people, mention.query) : []),
    [mention, people],
  );

  const typers = useApp((state) => state.typing[dmId] ?? NO_TYPERS);
  const hasTyping = typers.some((entry) => entry.until > now);

  // A typing label must clear even when nobody sends another key press. The
  // timer stops once the last label has expired.
  useEffect(() => {
    if (!hasTyping) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTyping]);

  useEffect(() => {
    setValue('');
    setMedia([]);
    setMention(null);
    setGifOpen(false);
    setEmojiOpen(false);
    // A phone must not open the keyboard just because a conversation was picked.
    if (!window.matchMedia('(pointer: coarse)').matches) textareaRef.current?.focus();
  }, [dmId]);

  const draft = useDraft(`dm:${dmId}`, value, setValue);

  useEffect(() => {
    function onClear(event: Event) {
      const detail = (event as CustomEvent<{ scope?: string; targetId?: string }>).detail;
      if (detail?.scope !== 'dm' || detail.targetId !== dmId) return;
      draft.clear();
      setMedia([]);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    window.addEventListener('cove:clear-composer', onClear);
    return () => window.removeEventListener('cove:clear-composer', onClear);
  }, [dmId, draft.clear]);

  /** Uploads one or more picked files, in order. Five per message. */
  async function attachMany(picked: FileList | File[]) {
    const files = Array.from(picked);
    if (files.length === 0) return;
    if (attaching.current) {
      toast('Wait for the current files to finish.', 'error');
      return;
    }
    if (media.length + files.length > 5) {
      toast('Send no more than five files in one message.', 'error');
      return;
    }
    attaching.current = true;
    setUploading(true);
    const added: typeof media = [];
    const cap =
      me?.plan === 'pro'
        ? 30 * 1024 * 1024
        : me?.plan === 'plus'
          ? 20 * 1024 * 1024
          : 10 * 1024 * 1024;
    const capMb = Math.round(cap / (1024 * 1024));
    for (const file of files) {
      const image = file.type.startsWith('image/');
      const video = file.type === 'video/mp4' || file.type === 'video/webm';
      if (image && file.size > cap) {
        toast(`${file.name} is too large. Pictures stay under ${capMb} MB.`, 'error');
        continue;
      }
      if (video && file.size > 8 * 1024 * 1024) {
        toast(`${file.name} is too large. Videos stay under 8 MB.`, 'error');
        continue;
      }
      if (!image && !video && file.size > cap) {
        toast(`${file.name} is too large. Files stay under ${capMb} MB.`, 'error');
        continue;
      }
      try {
        if (image) {
          const upload = await prepareImage(file, 'message');
          const { media: uploaded } = await api.uploadImage(upload, 'message');
          added.push({ ...uploaded, type: 'image', name: file.name, size: upload.size });
        } else if (video) {
          const { media: uploaded } = await api.uploadImage(file, 'video');
          added.push({ ...uploaded, type: 'video', name: file.name, size: file.size });
        } else {
          const { media: uploaded } = await api.uploadFile(file);
          added.push({
            ...uploaded,
            type: 'file',
            name: uploaded.name ?? file.name,
            size: uploaded.size ?? file.size,
          });
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : `Could not upload ${file.name}.`, 'error');
      }
    }
    if (added.length) setMedia((current) => [...current, ...added]);
    attaching.current = false;
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  }

  const typing = typers.filter((entry) => entry.until > now);
  const typingLabel =
    typing.length === 1
      ? `${typing[0].displayName} is typing…`
      : typing.length > 1
        ? `${typing
            .slice(0, 3)
            .map((entry) => entry.displayName)
            .join(', ')}${typing.length > 3 ? ` and ${typing.length - 3} more` : ''} are typing…`
        : null;
  const title = dmTitle(dm, me?.id);
  const placeholder = narrow
    ? 'Message'
    : dm.isGroup
      ? `Message ${title}`
      : peer
        ? `Message @${peer.displayName}`
        : 'Message';

  function autoGrow() {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }

  /** Puts text where the caret is, keeping the draft and the focus. */
  function insert(text: string) {
    const node = textareaRef.current;
    const start = node?.selectionStart ?? value.length;
    const end = node?.selectionEnd ?? start;
    setValue(`${value.slice(0, start)}${text}${value.slice(end)}`);
    requestAnimationFrame(() => {
      if (!node) return;
      node.focus();
      const caret = start + text.length;
      node.setSelectionRange(caret, caret);
      autoGrow();
    });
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
    if ((!content && media.length === 0) || sending || uploading) return;
    setSending(true);
    // Keep the words when the send is refused.
    const sent = await sendDmMessage(dmId, content, media);
    if (sent) {
      draft.clear();
      setMedia([]);
      typingAt.current = 0;
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div
      className="relative shrink-0 px-1 pb-3 pt-1 sm:px-4 sm:pb-6"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (event.dataTransfer.files.length) void attachMany(event.dataTransfer.files);
      }}
    >
      {dragging ? (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-tide-300/70 bg-ink-800/95 text-[15px] font-medium text-tide-100">
          Drop files to attach them
        </div>
      ) : null}
      {suggestions.length > 0 ? (
        <MentionMenu people={suggestions} active={mentionIndex} onPick={pickMention} />
      ) : null}
      <div className="flex h-5 items-center gap-1.5 px-1 text-[13px] text-[#dbdee1]">
        {typingLabel ? <span>{typingLabel}</span> : null}
      </div>
      {media.length > 0 || uploading ? (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {media.map((file, index) => (
            <div
              key={file.id}
              className="flex max-w-[220px] items-center gap-2 rounded-lg border border-ink-600 bg-ink-750 px-2 py-1.5 text-[12px] text-[#dbdee1]"
            >
              {file.type === 'file' ? (
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-ink-900 text-ink-400">
                  <FileText size={15} />
                </span>
              ) : file.type === 'video' ? (
                <video src={file.url} muted className="h-8 w-12 shrink-0 rounded object-cover" />
              ) : (
                <img src={file.url} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
              )}
              <span className="min-w-0 truncate">{file.name || 'File'}</span>
              <button
                type="button"
                onClick={() => setMedia((current) => current.filter((_, i) => i !== index))}
                title={`Remove ${file.name || 'the file'}`}
                aria-label={`Remove ${file.name || 'the file'}`}
                className="shrink-0 rounded p-0.5 text-ink-400 transition hover:text-white"
              >
                <X size={13} />
              </button>
            </div>
          ))}
          {uploading ? <span className="px-1 text-[11px] text-ink-400">Uploading…</span> : null}
        </div>
      ) : null}
      <div className="flex items-end gap-0.5 rounded-lg bg-ink-750 px-2 py-1.5 sm:gap-2 sm:px-4">
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => void attachMany(event.target.files ?? [])}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Send a picture, a video or a file"
          aria-label="Send a picture, a video or a file"
          className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-400 transition hover:bg-ink-650 hover:text-white disabled:opacity-50"
        >
          <Plus size={22} />
        </button>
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
          placeholder={placeholder}
          maxLength={4000}
          className="max-h-[200px] min-h-[24px] flex-1 resize-none bg-transparent py-1.5 text-[15px] leading-[1.375rem] text-[#dbdee1] placeholder:text-ink-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={() =>
            openModal({ kind: 'schedule', scope: 'dm', targetId: dmId, initial: value })
          }
          disabled={!value.trim() || media.length > 0}
          title="Schedule message"
          aria-label="Schedule message"
          className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded p-1.5 text-ink-400 transition hover:bg-ink-650 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Clock size={18} />
        </button>
        <div className="relative mb-0.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setGifOpen((open) => !open);
              setEmojiOpen(false);
            }}
            title="Search for a GIF"
            aria-label="Search for a GIF"
            aria-expanded={gifOpen}
            className="flex h-8 items-center rounded px-1.5 text-[11px] font-bold tracking-wide text-ink-400 transition hover:bg-ink-650 hover:text-white"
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
        <div className="relative mb-0.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setEmojiOpen((open) => !open);
              setGifOpen(false);
            }}
            title="Emoji"
            aria-label="Emoji"
            aria-expanded={emojiOpen}
            className="flex h-8 w-8 items-center justify-center rounded p-1.5 text-ink-400 transition hover:bg-ink-650 hover:text-white"
          >
            <Smile size={20} />
          </button>
          {emojiOpen ? (
            <EmojiPicker
              onPick={(emoji) => {
                insert(emoji);
                setEmojiOpen(false);
              }}
              onClose={() => setEmojiOpen(false)}
            />
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={(!value.trim() && media.length === 0) || sending || uploading}
          className={`mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition disabled:opacity-60 ${
            value.trim() || media.length > 0
              ? 'bg-tide-400 text-white hover:bg-tide-500'
              : 'cursor-not-allowed text-ink-500'
          }`}
          title="Send"
          aria-label="Send"
        >
          <Send size={18} />
        </button>
      </div>
      {value.length > 3600 ? (
        <div className="mt-1 flex justify-end px-1 text-[10px] text-ink-500">
          {value.length} / 4000
        </div>
      ) : null}
    </div>
  );
}
