import { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Plus, Send } from 'lucide-react';
import { api } from '../../lib/api';
import { sendDmGif, sendDmMessage } from '../../lib/chat';
import { useDraft } from '../../lib/drafts';
import { openModal, useApp } from '../../lib/store';
import { useMediaQuery } from '../../lib/useMediaQuery';
import type { DirectMessage } from '../../lib/types';
import { AttachmentChips, DropOverlay, EmojiButton, GifButton } from '../chat/composerBits';
import { MentionMenu, type MentionPerson } from '../chat/mentionMenu';
import { useAttachments } from '../chat/useAttachments';
import { useMentionBox } from '../chat/useMentionBox';
import { NO_TYPERS, dmTitle } from './shared';

/** The message box in a direct message: words, files, emoji, GIFs. */
export function DmComposer({ dmId, dm }: { dmId: string; dm: DirectMessage }) {
  const me = useApp((state) => state.user);
  const peer = dm.peer;
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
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
  const { media, setMedia, uploading, dragging, fileRef, attachMany, dragHandlers } =
    useAttachments(me?.plan);
  const {
    suggestions,
    mentionIndex,
    pickMention,
    updateMention,
    clearMention,
    mentionKeyDown,
  } = useMentionBox({
    people,
    textareaRef,
    value,
    setValue,
    onPicked: autoGrow,
  });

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
    clearMention();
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
      data-composer
      className="relative shrink-0 px-1 pb-3 pt-1 sm:px-4 sm:pb-6"
      {...dragHandlers}
    >
      <DropOverlay active={dragging} />
      {suggestions.length > 0 ? (
        <MentionMenu people={suggestions} active={mentionIndex} onPick={pickMention} />
      ) : null}
      <div className="flex h-5 items-center gap-1.5 px-1 text-[13px] text-[#dbdee1]">
        {typingLabel ? <span>{typingLabel}</span> : null}
      </div>
      <AttachmentChips
        media={media}
        uploading={uploading}
        showUploading
        onRemove={(index) => setMedia((current) => current.filter((_, i) => i !== index))}
      />
      <div data-composer-bar className="flex items-end gap-0.5 rounded-lg bg-ink-750 px-2 py-1.5 sm:gap-2 sm:px-4">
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
          onBlur={() => window.setTimeout(() => clearMention(), 120)}
          onKeyDown={(event) => {
            if (mentionKeyDown(event)) return;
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
        <GifButton
          open={gifOpen}
          setOpen={(open) => {
            setGifOpen(open);
            if (open) setEmojiOpen(false);
          }}
          onPick={(url) => void sendDmGif(dmId, url)}
        />
        <EmojiButton
          open={emojiOpen}
          setOpen={(open) => {
            setEmojiOpen(open);
            if (open) setGifOpen(false);
          }}
          onPick={insert}
        />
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
