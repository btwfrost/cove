import { useEffect, useMemo, useRef, useState } from 'react';
import { ImagePlus, Reply, Send, Smile, X } from 'lucide-react';
import { api } from '../../lib/api';
import { guildById, toast, useApp } from '../../lib/store';
import { prepareImage } from '../../lib/image';
import { sendGif, sendMessage, type ReplyTarget } from '../../lib/chat';
import { EmojiPicker } from './emojiPicker';
import { GifPicker } from './gifPicker';
import {
  MentionMenu,
  filterMentions,
  insertMention,
  mentionAt,
  type MentionPerson,
  type MentionState,
} from './mentionMenu';

const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_VIDEO = 8 * 1024 * 1024;

/** The event another part of the app sends to put "@name " in the message box. */
export type MentionDetail = { name: string };

type Attached = { id: string; url: string; type: 'image' | 'video' };

export function Composer({
  channelId,
  channelName,
  replyTo,
  onCancelReply,
}: {
  channelId: string;
  channelName: string;
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
}) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [media, setMedia] = useState<Attached | null>(null);
  const [uploading, setUploading] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [mention, setMention] = useState<MentionState>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);
  const members = useApp((state) => guildById(state, state.activeGuildId)?.members ?? []);
  const people = useMemo<MentionPerson[]>(
    () =>
      members.map((member) => ({
        id: member.id,
        username: member.username,
        displayName: member.displayName,
        isBot: member.isBot,
      })),
    [members],
  );
  const suggestions = useMemo(
    () => (mention ? filterMentions(people, mention.query) : []),
    [mention, people],
  );

  useEffect(() => {
    setValue('');
    setMedia(null);
    setEmojiOpen(false);
    setMention(null);
    textareaRef.current?.focus();
  }, [channelId]);

  useEffect(() => {
    if (replyTo) textareaRef.current?.focus();
  }, [replyTo]);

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
    const next = `${value.slice(0, start)}${text}${value.slice(end)}`;
    setValue(next);
    requestAnimationFrame(() => {
      if (!node) return;
      node.focus();
      const caret = start + text.length;
      node.setSelectionRange(caret, caret);
      autoGrow();
    });
  }

  // A mention from the member menu lands at the caret and keeps the draft.
  useEffect(() => {
    function onMention(event: Event) {
      const name = (event as CustomEvent<MentionDetail>).detail?.name?.trim().replace(/^@+/, '');
      if (!name) return;
      const node = textareaRef.current;
      if (!node) return;
      const start = node.selectionStart ?? node.value.length;
      const end = node.selectionEnd ?? start;
      const needsSpace = start > 0 && !/\s/.test(node.value[start - 1] ?? '');
      const inserted = `${needsSpace ? ' ' : ''}@${name} `;
      const next = `${node.value.slice(0, start)}${inserted}${node.value.slice(end)}`;
      setValue(next);
      setMention(null);
      requestAnimationFrame(() => {
        node.focus();
        const caret = start + inserted.length;
        node.setSelectionRange(caret, caret);
        autoGrow();
      });
    }
    window.addEventListener('cove:mention', onMention);
    return () => window.removeEventListener('cove:mention', onMention);
  }, []);

  function pickMention(person: MentionPerson) {
    if (!mention) return;
    insertMention(textareaRef.current, value, mention, person.username, setValue);
    setMention(null);
    setMentionIndex(0);
    requestAnimationFrame(autoGrow);
  }

  function updateMention(node: HTMLTextAreaElement) {
    const next = mentionAt(node.value, node.selectionStart ?? node.value.length);
    setMention(next);
    setMentionIndex(0);
  }

  async function attach(file: File | undefined) {
    if (!file) return;
    const image = file.type.startsWith('image/');
    const video = file.type === 'video/mp4' || file.type === 'video/webm';
    if (!image && !video) {
      toast('Pick a PNG, JPEG, WebP or GIF picture, or an MP4 or WebM video.', 'error');
      return;
    }
    if (image && file.size > MAX_IMAGE) {
      toast('That picture is too large. Keep it under 10 MB.', 'error');
      return;
    }
    if (video && file.size > MAX_VIDEO) {
      toast('That video is too large. Keep it under 8 MB.', 'error');
      return;
    }
    if (media) {
      toast('Send the file you picked first.', 'error');
      return;
    }
    setUploading(true);
    try {
      // Large still pictures shrink in the browser. A GIF keeps its animation.
      const upload = image ? await prepareImage(file, 'message') : file;
      const { media: uploaded } = await api.uploadImage(upload, video ? 'video' : 'message');
      setMedia({ ...uploaded, type: video ? 'video' : 'image' });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not upload that file.', 'error');
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
    textareaRef.current?.focus();
  }

  async function submit() {
    const content = value.trim();
    if ((!content && !media) || sending) return;
    setSending(true);
    // The draft goes only when the server took it. A refused send keeps the
    // words, the file and the reply target, so nothing is picked again.
    const sent = await sendMessage(channelId, content, replyTo ?? undefined, media);
    if (sent) {
      setValue('');
      setMedia(null);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      onCancelReply();
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div className="relative shrink-0 px-3 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-1 sm:px-5 sm:pb-4">
      {suggestions.length > 0 ? (
        <MentionMenu people={suggestions} active={mentionIndex} onPick={pickMention} />
      ) : null}
      <TypingIndicator channelId={channelId} />
      {replyTo ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-ink-650 bg-ink-750/80 px-2.5 py-1.5 text-[11px] text-slate-400">
          <Reply size={12} className="shrink-0 text-slate-500" />
          <span className="shrink-0 font-medium text-slate-300">Replying to {replyTo.authorName}</span>
          <span className="truncate">{replyTo.content}</span>
          <button
            type="button"
            onClick={onCancelReply}
            title="Cancel reply"
            aria-label="Cancel reply"
            className="ml-auto shrink-0 rounded p-0.5 text-slate-500 transition hover:bg-ink-650 hover:text-white"
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
      {media ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-ink-650 bg-ink-750/80 px-2.5 py-1.5 text-[11px] text-slate-300">
          {media.type === 'video' ? (
            <video src={media.url} muted className="h-9 w-14 rounded object-cover" />
          ) : (
            <img src={media.url} alt="" className="h-9 w-9 rounded object-cover" />
          )}
          <span>{media.type === 'video' ? 'Video ready' : 'Picture ready'}</span>
          <button
            type="button"
            onClick={() => setMedia(null)}
            title="Remove the file"
            aria-label="Remove the file"
            className="ml-auto shrink-0 rounded p-0.5 text-slate-500 transition hover:bg-ink-650 hover:text-white"
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
      <div className="flex items-end gap-2 rounded-2xl border border-white/[0.045] bg-ink-800/50 px-2 py-2">
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm"
          onChange={(event) => void attach(event.target.files?.[0])}
          className="hidden"
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Send a picture or a video"
          aria-label="Send a picture or a video"
          className="mb-0.5 shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white disabled:opacity-50"
        >
          <ImagePlus size={17} />
        </button>
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              setGifOpen((open) => !open);
              setEmojiOpen(false);
            }}
            title="Search for a GIF"
            aria-label="Search for a GIF"
            aria-expanded={gifOpen}
            className="mb-0.5 rounded-lg px-1 py-1.5 text-[10px] font-bold tracking-wide text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            GIF
          </button>
          {gifOpen ? (
            <GifPicker
              onPick={(url) => {
                // The GIF goes out as a picture at once, not as a link in the box.
                setGifOpen(false);
                void sendGif(channelId, url);
              }}
              onClose={() => setGifOpen(false)}
            />
          ) : null}
        </div>
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => setEmojiOpen((open) => !open)}
            title="Emoji"
            aria-label="Emoji"
            aria-expanded={emojiOpen}
            className="mb-0.5 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            <Smile size={17} />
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
              void api.typing(channelId).catch(() => undefined);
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
          placeholder={`Message #${channelName}`}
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
        <span>
          {uploading
            ? 'Uploading…'
            : 'Enter sends · Shift + Enter adds a line · GIFs send as pictures'}
        </span>
        {value.length > 3600 ? <span>{value.length} / 4000</span> : null}
      </div>
    </div>
  );
}

export function TypingIndicator({ channelId }: { channelId: string }) {
  const typers = useApp((state) => state.typing[channelId] ?? NO_TYPERS);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 1500);
    return () => window.clearInterval(timer);
  }, []);

  const active = typers.filter((entry) => entry.until > Date.now());
  if (!active.length) return <div className="h-5" data-tick={tick} />;
  const names = active.map((entry) => entry.displayName);
  const label =
    names.length === 1
      ? `${names[0]} is typing`
      : names.length === 2
        ? `${names[0]} and ${names[1]} are typing`
        : `${names.length} people are typing`;

  return (
    <div className="flex h-5 items-center gap-1.5 px-1 text-[11px] text-slate-400">
      <span className="flex gap-0.5">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="h-1 w-1 animate-bounce rounded-full bg-tide-400"
            style={{ animationDelay: `${dot * 120}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  );
}
