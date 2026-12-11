import { useEffect, useRef, useState } from 'react';
import { Reply, Send, X } from 'lucide-react';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { sendMessage, type ReplyTarget } from '../../lib/chat';

const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];

/** The event another part of the app sends to put "@name " in the message box. */
export type MentionDetail = { name: string };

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
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const typingAt = useRef(0);

  useEffect(() => {
    setValue('');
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

  async function submit() {
    const content = value.trim();
    if (!content || sending) return;
    setSending(true);
    // The draft goes only when the server took it. A refused send keeps the
    // words and the reply target, so nothing is retyped.
    const sent = await sendMessage(channelId, content, replyTo ?? undefined);
    if (sent) {
      setValue('');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      onCancelReply();
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div className="shrink-0 px-3 pb-4 pt-1 sm:px-5">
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
      <div className="flex items-end gap-2 rounded-2xl border border-ink-650 bg-ink-750/80 px-3 py-2 transition focus-within:border-tide-500/40">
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
              void api.typing(channelId).catch(() => undefined);
            }
          }}
          onKeyDown={(event) => {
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
          disabled={!value.trim() || sending}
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
