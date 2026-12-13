import { useEffect, useRef, useState } from 'react';
import { Reply, Send, X } from 'lucide-react';
import { guildById, useApp } from '../../lib/store';
import { loadReplies, sendMessage } from '../../lib/chat';
import { fullStamp, timeOfDay } from '../../lib/time';
import type { GuildMember, Message } from '../../lib/types';
import { Avatar } from '../ui';
import {
  MentionMenu,
  filterMentions,
  insertMention,
  mentionAt,
  type MentionPerson,
  type MentionState,
} from './mentionMenu';

const NO_MESSAGES: Message[] = [];
const NO_MEMBERS: GuildMember[] = [];

/** Loaded replies plus any that arrived in this channel while the panel was open. */
function mergeReplies(loaded: Message[], live: Message[]): Message[] {
  const seen = new Set(loaded.map((one) => one.id));
  const extra = live.filter((one) => !seen.has(one.id));
  if (!extra.length) return loaded;
  return [...loaded, ...extra].sort((a, b) => a.createdAt - b.createdAt);
}

export function ThreadPanel({
  messageId,
  channelId,
  canSend,
  onClose,
}: {
  messageId: string;
  channelId: string;
  canSend: boolean;
  onClose: () => void;
}) {
  const members = useApp((state) => guildById(state, state.activeGuildId)?.members ?? NO_MEMBERS);
  const currentUserId = useApp((state) => state.user?.id ?? null);
  // The channel list already holds every reply that arrives live, so the panel
  // reads it instead of loading once and going quiet.
  const channelMessages = useApp((state) => state.messages[channelId] ?? NO_MESSAGES);
  const liveReplies = channelMessages.filter((one) => one.replyTo?.id === messageId);
  const [thread, setThread] = useState<{ parent: Message; replies: Message[] } | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [missing, setMissing] = useState(false);
  const [mention, setMention] = useState<MentionState>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const swipe = useRef<{ x: number; y: number; at: number } | null>(null);

  const mentionPeople: MentionPerson[] = members
    .filter((member) => member.id !== currentUserId)
    .map((member) => ({
      id: member.id,
      username: member.username,
      displayName: member.displayName,
      isBot: member.isBot,
    }));
  const suggestions = mention ? filterMentions(mentionPeople, mention.query) : [];

  async function load() {
    const data = await loadReplies(messageId);
    if (!data) {
      setMissing(true);
      return;
    }
    setMissing(false);
    setThread(data);
  }

  useEffect(() => {
    setThread(null);
    setMissing(false);
    setDraft('');
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageId]);

  useEffect(() => {
    if (thread) endRef.current?.scrollIntoView({ block: 'end' });
  }, [thread?.replies.length]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function pickMention(person: MentionPerson) {
    if (!mention) return;
    insertMention(textareaRef.current, draft, mention, person.username, setDraft);
    setMention(null);
    setMentionIndex(0);
  }

  async function send() {
    const content = draft.trim();
    if (!content || sending || !thread) return;
    setMention(null);
    setSending(true);
    const parent = thread.parent;
    const sent = await sendMessage(channelId, content, {
      id: parent.id,
      authorName: members.find((one) => one.id === parent.authorId)?.displayName ?? 'Someone',
      content: parent.content.slice(0, 80),
    });
    if (sent) {
      setDraft('');
      await load();
    }
    setSending(false);
  }

  function nameFor(message: Message) {
    if (message.authorId === currentUserId) return 'You';
    return members.find((one) => one.id === message.authorId)?.displayName ?? 'Former member';
  }

  const replies = thread ? mergeReplies(thread.replies, liveReplies) : liveReplies;

  // A right swipe closes the panel on a phone. A mostly vertical move is a
  // scroll of the replies, so it is left alone.
  return (
    <>
      <div className="fixed inset-0 z-30 bg-ink-950/60 lg:hidden" onClick={onClose} />
      <aside
        data-thread-panel
        aria-label="Thread"
        onTouchStart={(event) => {
          const touch = event.touches[0];
          if (!touch) return;
          swipe.current = { x: touch.clientX, y: touch.clientY, at: Date.now() };
        }}
        onTouchEnd={(event) => {
          const start = swipe.current;
          swipe.current = null;
          const touch = event.changedTouches[0];
          if (!start || !touch) return;
          if (!window.matchMedia('(max-width: 1023px)').matches) return;
          const dx = touch.clientX - start.x;
          const dy = Math.abs(touch.clientY - start.y);
          if (dx >= 60 && dx > dy * 1.6 && Date.now() - start.at < 900) onClose();
        }}
        className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-ink-700 bg-ink-800 pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] lg:relative lg:z-0 lg:w-[340px] lg:shrink-0"
      >
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink-700/80 px-3">
          <Reply size={15} className="text-slate-400" />
          <h2 className="text-sm font-semibold text-white">Thread</h2>
          <button
            type="button"
            onClick={onClose}
            title="Close thread"
            aria-label="Close thread"
            className="ml-auto rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            <X size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          {missing ? (
            <p className="text-sm text-slate-500">This message is gone.</p>
          ) : !thread ? (
            <p className="text-sm text-slate-500">Loading…</p>
          ) : (
            <>
              <div className="rounded-xl border border-ink-700 bg-ink-850 p-2.5">
                <div className="flex items-center gap-2 text-[11px] text-slate-500">
                  <span className="font-semibold text-slate-300">{nameFor(thread.parent)}</span>
                  <span>{fullStamp(thread.parent.createdAt)}</span>
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-200">
                  {thread.parent.content}
                </p>
              </div>

              <p className="mt-3 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                {replies.length} {replies.length === 1 ? 'reply' : 'replies'}
              </p>

              <ul className="mt-1.5 space-y-2.5">
                {replies.map((reply) => (
                  <li key={reply.id} className="flex gap-2">
                    <Avatar
                      name={nameFor(reply)}
                      color={members.find((one) => one.id === reply.authorId)?.avatarColor ?? '#64748b'}
                      size={26}
                      src={members.find((one) => one.id === reply.authorId)?.avatarUrl}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-[11px] text-slate-500">
                        <span className="font-semibold text-slate-300">{nameFor(reply)}</span>
                        <span>{timeOfDay(reply.createdAt)}</span>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-[0.9rem] text-slate-200">
                        {reply.content}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
              <div ref={endRef} />
            </>
          )}
        </div>

        {!canSend ? (
          <div className="shrink-0 border-t border-white/[0.045] px-3 py-3 text-xs text-slate-500">
            Only staff can post in this channel.
          </div>
        ) : (
        <div className="relative shrink-0 border-t border-white/[0.045] p-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))]">
          {suggestions.length > 0 ? (
            <MentionMenu
              people={suggestions}
              active={mentionIndex}
              onPick={pickMention}
            />
          ) : null}
          <div className="flex items-end gap-2 rounded-xl border border-white/[0.045] bg-ink-800/50 px-2.5 py-1.5">
            <textarea
              ref={textareaRef}
              value={draft}
              rows={1}
              onChange={(event) => {
                setDraft(event.target.value);
                setMention(mentionAt(event.target.value, event.target.selectionStart ?? 0));
                setMentionIndex(0);
              }}
              onKeyDown={(event) => {
                if (suggestions.length > 0) {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setMentionIndex((index) => (index + 1) % suggestions.length);
                    return;
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setMentionIndex(
                      (index) => (index - 1 + suggestions.length) % suggestions.length,
                    );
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
                  void send();
                }
              }}
              placeholder="Reply in thread"
              maxLength={4000}
              className="max-h-32 min-h-[24px] flex-1 resize-none bg-transparent py-1 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void send()}
              disabled={!draft.trim() || sending || !thread}
              title="Send reply"
              className="mb-0.5 rounded-lg p-1.5 text-ink-900 transition disabled:cursor-not-allowed disabled:bg-ink-600 disabled:text-slate-500"
              style={{ background: 'var(--accent)' }}
            >
              <Send size={14} />
            </button>
          </div>
        </div>
        )}
      </aside>
    </>
  );
}
