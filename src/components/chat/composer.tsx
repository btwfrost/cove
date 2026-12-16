import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Plus, Reply, Send, Smile, X } from 'lucide-react';
import { api } from '../../lib/api';
import { useDraft } from '../../lib/drafts';
import { guildById, toast, useApp } from '../../lib/store';
import { prepareImage } from '../../lib/image';
import { sendGif, sendMessage, type ReplyTarget } from '../../lib/chat';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { EmojiPicker } from './emojiPicker';
import { GifPicker } from './gifPicker';
import { PollComposer } from './pollComposer';
import { MobileToolsMenu, PollTool, ScheduleTool } from './composerTools';
import {
  MentionMenu,
  filterMentions,
  insertMention,
  mentionAt,
  type MentionPerson,
  type MentionState,
} from './mentionMenu';

const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];
const MAX_VIDEO = 8 * 1024 * 1024;

/** The chat upload cap follows the plan. The server checks the same rule. */
function uploadCap(plan: string | undefined) {
  if (plan === 'pro') return 30 * 1024 * 1024;
  if (plan === 'plus') return 20 * 1024 * 1024;
  return 10 * 1024 * 1024;
}

/** The event another part of the app sends to put "@name " in the message box. */
export type MentionDetail = { name: string };

type Attached = { id: string; url: string; type: 'image' | 'video' | 'file'; name?: string; size?: number };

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
  const [media, setMedia] = useState<Attached[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const attaching = useRef(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [pollOpen, setPollOpen] = useState(false);
  const [mention, setMention] = useState<MentionState>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);
  const narrow = useMediaQuery('(max-width: 359px)');
  const members = useApp((state) => guildById(state, state.activeGuildId)?.members ?? []);
  const me = useApp((state) => state.user);
  const maxBytes = uploadCap(me?.plan);
  const maxMb = Math.round(maxBytes / (1024 * 1024));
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
    setMedia([]);
    setEmojiOpen(false);
    setGifOpen(false);
    setPollOpen(false);
    setMention(null);
    // A phone must not open the keyboard just because a channel was picked.
    // A mouse or trackpad still gets the caret, as before.
    if (!window.matchMedia('(pointer: coarse)').matches) textareaRef.current?.focus();
  }, [channelId]);

  const draft = useDraft(`channel:${channelId}`, value, setValue);

  useEffect(() => {
    function onClear(event: Event) {
      const detail = (event as CustomEvent<{ scope?: string; targetId?: string }>).detail;
      if (detail?.scope !== 'channel' || detail.targetId !== channelId) return;
      draft.clear();
      setMedia([]);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    window.addEventListener('cove:clear-composer', onClear);
    return () => window.removeEventListener('cove:clear-composer', onClear);
  }, [channelId, draft.clear]);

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

  /** Uploads one or more picked files, in order. Five files per message. */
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
    const added: Attached[] = [];
    for (const file of files) {
      const image = file.type.startsWith('image/');
      const video = file.type === 'video/mp4' || file.type === 'video/webm';
      if (image && file.size > maxBytes) {
        toast(`${file.name} is too large. Pictures stay under ${maxMb} MB.`, 'error');
        continue;
      }
      if (video && file.size > MAX_VIDEO) {
        toast(`${file.name} is too large. Videos stay under 8 MB.`, 'error');
        continue;
      }
      if (!image && !video && file.size > maxBytes) {
        toast(`${file.name} is too large. Files stay under ${maxMb} MB.`, 'error');
        continue;
      }
      try {
        if (image) {
          // Large still pictures shrink in the browser. A GIF keeps its animation.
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
        toast(
          error instanceof Error ? error.message : `Could not upload ${file.name}.`,
          'error',
        );
      }
    }
    if (added.length) setMedia((current) => [...current, ...added]);
    attaching.current = false;
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
    textareaRef.current?.focus();
  }

  async function submit() {
    const content = value.trim();
    if ((!content && media.length === 0) || sending) return;
    setSending(true);
    // The draft goes only when the server took it. A refused send keeps the
    // words, the files and the reply target, so nothing is picked again.
    const sent = await sendMessage(channelId, content, replyTo ?? undefined, media);
    if (sent) {
      draft.clear();
      setMedia([]);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      onCancelReply();
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  function togglePoll() {
    setPollOpen((open) => !open);
    setGifOpen(false);
    setEmojiOpen(false);
  }

  return (
    <div
      className="relative shrink-0 px-1.5 pb-3 pt-1 sm:px-4 sm:pb-6"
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
      <TypingIndicator channelId={channelId} />
      {pollOpen ? (
        <PollComposer channelId={channelId} onClose={() => setPollOpen(false)} />
      ) : null}
      {replyTo ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-t-lg bg-ink-750/80 px-4 py-2 text-[13px] text-ink-400">
          <Reply size={14} className="shrink-0 -scale-x-100 text-ink-400" />
          <span className="shrink-0 font-medium text-[#dbdee1]">
            Replying to {replyTo.authorName}
          </span>
          <span className="truncate">{replyTo.content}</span>
          <button
            type="button"
            onClick={onCancelReply}
            title="Cancel reply"
            aria-label="Cancel reply"
            className="ml-auto shrink-0 rounded p-0.5 text-ink-400 transition hover:text-white"
          >
            <X size={14} />
          </button>
        </div>
      ) : null}
      {media.length > 0 ? (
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
                onClick={() => setMedia((current) => current.filter((_, i) => i !== index))}
                title={`Remove ${file.name || 'the file'}`}
                aria-label={`Remove ${file.name || 'the file'}`}
                className="shrink-0 rounded p-0.5 text-ink-400 transition hover:text-white"
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="flex items-end gap-1 rounded-lg bg-ink-750 px-2.5 py-1.5 sm:gap-2 sm:px-4">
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
          title="Send pictures, videos or files"
          aria-label="Send pictures, videos or files"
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
          placeholder={narrow ? 'Message' : `Message #${channelName}`}
          maxLength={4000}
          className="max-h-[200px] min-h-[24px] flex-1 resize-none bg-transparent py-1.5 text-[15px] leading-[1.375rem] text-[#dbdee1] placeholder:text-ink-500 focus:outline-none"
        />
        <MobileToolsMenu
          channelId={channelId}
          value={value}
          mediaCount={media.length}
          pollOpen={pollOpen}
          onTogglePoll={togglePoll}
          onBeforeOpen={() => {
            setGifOpen(false);
            setEmojiOpen(false);
          }}
        />
        <ScheduleTool
          channelId={channelId}
          value={value}
          mediaCount={media.length}
          variant="toolbar"
        />
        <PollTool pollOpen={pollOpen} onToggle={togglePoll} variant="toolbar" />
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
                void sendGif(channelId, url);
              }}
              onClose={() => setGifOpen(false)}
            />
          ) : null}
        </div>
        <div className="relative mb-0.5 shrink-0">
          <button
            type="button"
            onClick={() => setEmojiOpen((open) => !open)}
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
      {uploading || value.length > 3600 ? (
        <div className="mt-1 flex justify-between px-1 text-[10px] text-ink-500">
          <span>{uploading ? 'Uploading…' : ''}</span>
          {value.length > 3600 ? <span>{value.length} / 4000</span> : null}
        </div>
      ) : null}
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
    <div className="flex h-5 items-center gap-1.5 px-1 text-[13px] text-[#dbdee1]">
      <span className="flex gap-0.5">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#b5bac1]"
            style={{ animationDelay: `${dot * 120}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  );
}
