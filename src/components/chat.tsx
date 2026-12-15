import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  Bookmark,
  Gem,
  Hash,
  HelpCircle,
  Lock,
  Pin,
  Search,
  UserPlus,
  Users,
  Volume2,
} from 'lucide-react';
import { channelById, guildById, openModal, store, useApp } from '../lib/store';
import { takeJump } from '../lib/jump';
import {
  cancelWarmReads,
  loadMessages,
  loadOlder,
  loadReactionRoles,
  warmGuildChannels,
  type ReplyTarget,
} from '../lib/chat';
import type { GuildMember, Message, ReactionRole } from '../lib/types';
import { buildMentionSet } from '../lib/mentions';
import {
  holdAnchor,
  holdBottom,
  readScroll,
  saveScroll,
  savedAtBottom,
  type SavedScroll,
  type ScrollHold,
} from '../lib/scrollMemory';
import { fullStamp } from '../lib/time';
import { useNow } from '../lib/useNow';
import { EmptyState, Logo } from './ui';
import { MessageRow } from './chat/messageRow';
import { DayDivider, sameDay } from './chat/dayDivider';
import { Composer } from './chat/composer';
import { ThreadPanel } from './chat/threadPanel';
import { PinnedPanel } from './chat/pinnedPanel';
import { SavedPanel } from './chat/savedPanel';
import { VoiceStage } from './chat/voiceStage';
import { Palette } from './Palette';
import { Onboarding } from './onboarding';

export { sameDay } from './chat/dayDivider';
export { MessageRow } from './chat/messageRow';

const NO_MESSAGES: Message[] = [];
const NO_MEMBERS: GuildMember[] = [];
const NO_REACTION_ROLES: ReactionRole[] = [];

/** Ask the open message box to put "@name " at the caret. */
export function mention(name: string) {
  window.dispatchEvent(new CustomEvent('cove:mention', { detail: { name } }));
}

export function ChatView() {
  const channel = useApp((state) => channelById(state, state.activeChannelId)?.channel ?? null);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const guildId = useApp((state) => state.activeGuildId);
  const me = useApp((state) => state.user);
  const now = useNow();
  const canSend = useApp((state) => state.canSend[state.activeChannelId ?? ''] ?? true);
  const channelRoles = useApp(
    (state) => state.reactionRoles[state.activeChannelId ?? ''] ?? NO_REACTION_ROLES,
  );
  const rolesByMessage = useMemo(() => {
    const map: Record<string, ReactionRole[]> = {};
    for (const role of channelRoles) (map[role.messageId] ??= []).push(role);
    return map;
  }, [channelRoles]);
  const myMember = guild?.members.find((member) => member.id === me?.id);
  const timeoutUntil = myMember?.timeoutUntil ?? 0;
  const timedOut = timeoutUntil > now;
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [pinsOpen, setPinsOpen] = useState(false);
  const [savedOpen, setSavedOpen] = useState(false);
  const loadingMessages = useApp(
    (state) => state.messagesLoading[state.activeChannelId ?? ''] === true,
  );
  const messagesError = useApp(
    (state) => state.messagesError[state.activeChannelId ?? ''] ?? null,
  );

  useEffect(() => {
    function onOpenThread(event: Event) {
      const detail = (event as CustomEvent<{ channelId?: string; messageId?: string }>).detail;
      if (detail?.channelId === channel?.id && detail.messageId) setThreadId(detail.messageId);
    }
    window.addEventListener('cove:open-thread', onOpenThread);
    return () => window.removeEventListener('cove:open-thread', onOpenThread);
  }, [channel?.id]);
  const [findInChannel, setFindInChannel] = useState(false);

  // A reply target, an open thread and a channel search belong to one channel only.
  useEffect(() => {
    setReplyTo(null);
    setThreadId(null);
    setPinsOpen(false);
    setFindInChannel(false);
  }, [channel?.id]);

  useEffect(() => {
    // A click must get the connection before any background warming. Loading
    // marks the channel read only after its words arrive.
    cancelWarmReads();
    if (channel && channel.type === 'text') void loadMessages(channel.id);
  }, [channel?.id, channel?.type]);

  useEffect(() => {
    if (channel?.type === 'text') void loadReactionRoles(channel.id);
  }, [channel?.id, channel?.type]);

  // Warm the other channels once the open one has had the connection.
  useEffect(() => {
    if (guildId) warmGuildChannels(guildId);
  }, [guildId]);

  if (!channel || !guildId) {
    return (
      <div className="flex h-full items-center justify-center">
        <EmptyState
          icon={<Logo size={28} />}
          title="Nothing open yet"
          body="Choose a channel on the left, or make a server to start your own place."
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header className="chat-header flex h-12 shrink-0 items-center gap-2 bg-ink-800 px-3 shadow-[0_1px_0_rgba(0,0,0,0.2)] sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded p-1.5 text-ink-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back to channels"
        >
          <ArrowLeft size={20} />
        </button>
        {channel.type === 'voice' ? (
          <Volume2 size={24} className="shrink-0 text-[#80848e]" />
        ) : (
          <Hash size={24} className="shrink-0 text-[#80848e]" />
        )}
        <h1 className="min-w-0 max-w-[45%] shrink-0 truncate text-[16px] font-semibold leading-5 text-white">
          {channel.name}
        </h1>
        {channel.topic ? (
          <>
            <span className="mx-1 hidden h-6 w-px shrink-0 bg-ink-600 sm:block" />
            <p className="chat-topic hidden min-w-0 flex-1 truncate text-[14px] leading-5 text-[#b5bac1] sm:block">
              {channel.topic}
            </p>
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
          <button
            type="button"
            onClick={() => openModal({ kind: 'inbox' })}
            className="rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:p-1.5"
            title="Inbox"
            aria-label="Inbox"
          >
            <Bell size={20} />
          </button>
          <button
            type="button"
            onClick={() => setSavedOpen(true)}
            className="rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:p-1.5"
            title="Saved messages"
            aria-label="Saved messages"
          >
            <Bookmark size={20} />
          </button>
          {channel.type === 'text' ? (
            <button
              type="button"
              onClick={() => setPinsOpen(true)}
              className="rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:p-1.5"
              title="Pinned messages"
              aria-label="Pinned messages"
            >
              <Pin size={20} />
            </button>
          ) : null}
          {channel.type === 'text' ? (
            <button
              type="button"
              onClick={() => setFindInChannel(true)}
              className="rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:p-1.5"
              title={`Search in #${channel.name}`}
              aria-label={`Search in #${channel.name}`}
            >
              <Search size={20} />
            </button>
          ) : null}
          <button
            type="button"
            title="Search (Ctrl K)"
            aria-label="Search (Ctrl K)"
            onClick={() =>
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
            }
            className="chat-search-hint hidden h-6 min-w-[130px] items-center gap-1.5 rounded-[4px] bg-ink-900 px-1.5 text-[13px] text-ink-500 transition hover:bg-ink-750 hover:text-[#dbdee1] sm:flex"
          >
            <Search size={13} className="shrink-0" />
            <span className="flex-1 text-left">Search</span>
            <kbd className="rounded border border-ink-600 px-1 text-[10px] font-medium leading-4">
              Ctrl K
            </kbd>
          </button>
          {guild ? (
            <button
              type="button"
              onClick={() => openModal({ kind: 'invite' })}
              className="hidden rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:block sm:p-1.5"
              title="Invite people"
              aria-label="Invite people"
            >
              <UserPlus size={20} />
            </button>
          ) : null}
          <a
            href="/support"
            className="rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:p-1.5"
            title="Help and support"
            aria-label="Help and support"
          >
            <HelpCircle size={20} />
          </a>
          <a
            href="/settings/account"
            className="hidden rounded p-1 text-tide-300 transition hover:bg-ink-700 hover:text-white sm:block sm:p-1.5"
            title="Plans and account upgrade"
            aria-label="Plans and account upgrade"
          >
            <Gem size={20} />
          </a>
          <button
            type="button"
            onClick={() => store.set({ mobile: 'members' })}
            className="rounded p-1 text-[#b5bac1] transition hover:bg-ink-700 hover:text-white sm:p-1.5 xl:hidden"
            title="Members"
            aria-label="Members"
          >
            <Users size={20} />
          </button>
        </div>
      </header>

      {channel.type === 'voice' ? (
        <VoiceStage channelId={channel.id} name={channel.name} topic={channel.topic} />
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <Onboarding />
            <MessageList
              channelId={channel.id}
              loading={loadingMessages}
              error={messagesError}
              canPin={guild?.role === 'owner' || guild?.role === 'admin'}
              reactionRoles={rolesByMessage}
              onReply={setReplyTo}
              onOpenThread={(message) => setThreadId(message.id)}
            />
            {timedOut ? (
              <div className="border-t border-amber-400/20 bg-amber-400/[0.06] px-4 py-3 text-xs leading-relaxed text-amber-200">
                You are timed out in this server until {fullStamp(timeoutUntil)}. You can still
                read, but you cannot post, react or join voice.
              </div>
            ) : !canSend ? (
              <div className="flex items-start gap-2 border-t border-white/[0.045] px-4 py-3 text-xs leading-relaxed text-slate-500">
                <Lock size={13} className="mt-0.5 shrink-0" />
                Only staff can post in this channel. You can still read.
              </div>
            ) : (
              <Composer
                channelId={channel.id}
                channelName={channel.name}
                replyTo={replyTo}
                onCancelReply={() => setReplyTo(null)}
              />
            )}
          </div>
          {threadId ? (
            <ThreadPanel
              messageId={threadId}
              channelId={channel.id}
              canSend={canSend}
              onClose={() => setThreadId(null)}
            />
          ) : null}
        </div>
      )}
      {pinsOpen && channel ? (
        <PinnedPanel
          channelId={channel.id}
          canPin={guild?.role === 'owner' || guild?.role === 'admin'}
          onClose={() => setPinsOpen(false)}
        />
      ) : null}
      {savedOpen ? <SavedPanel onClose={() => setSavedOpen(false)} /> : null}
      {findInChannel && channel ? (
        <Palette
          scope={{ id: channel.id, name: channel.name }}
          onClose={() => setFindInChannel(false)}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------- messages */

function MessageList({
  channelId,
  loading,
  error,
  canPin,
  reactionRoles,
  onReply,
  onOpenThread,
}: {
  channelId: string;
  loading: boolean;
  error: string | null;
  canPin: boolean;
  reactionRoles: Record<string, ReactionRole[]>;
  onReply: (target: ReplyTarget) => void;
  onOpenThread: (message: Message) => void;
}) {
  const messages = useApp((state) => state.messages[channelId] ?? NO_MESSAGES);
  const hasMore = useApp((state) => state.hasMore[channelId] ?? false);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const members = guild?.members ?? NO_MEMBERS;
  const role = guild?.role ?? 'member';
  const currentUserId = useApp((state) => state.user?.id ?? null);
  // One lookup and one mention set per channel, not one of each per row.
  const memberById = useMemo(
    () => new Map(members.map((member) => [member.id, member])),
    [members],
  );
  const knownMentions = useMemo(
    () => buildMentionSet(guild?.roles, members),
    [guild?.roles, members],
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Distance from the bottom before this render. This survives a missed
  // scroll event, so a new picture does not pull a reader away from old text.
  const lastDistance = useRef(0);
  const restored = useRef(false);
  const restoring = useRef(false);
  const holdRef = useRef<ScrollHold | null>(null);
  const savedRef = useRef<SavedScroll | null>(null);
  const olderRun = useRef<Promise<boolean> | null>(null);
  const loadingOlder = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const hasMessages = messages.length > 0;

  function stopHold() {
    const hold = holdRef.current;
    holdRef.current = null;
    hold?.stop();
  }

  function makeHold(
    create: (onEnd: () => void) => ScrollHold | null,
  ): ScrollHold | null {
    let hold: ScrollHold | null = null;
    hold = create(() => {
      if (holdRef.current === hold) holdRef.current = null;
    });
    return hold;
  }

  // One older-page request at a time. A restore and a scroll to the top can
  // ask together; two answers would prepend the same page twice.
  function loadOlderOnce() {
    if (olderRun.current) return olderRun.current;
    loadingOlder.current = true;
    const run = loadOlder(channelId)
      .then(() => true)
      .finally(() => {
        loadingOlder.current = false;
        if (olderRun.current === run) olderRun.current = null;
      });
    olderRun.current = run;
    return run;
  }

  useLayoutEffect(() => {
    stopHold();
    setEditingId(null);
    restored.current = false;
    const saved = readScroll(`channel:${channelId}`);
    savedRef.current = saved;
    olderRun.current = null;
    loadingOlder.current = false;
    stick.current = !saved || savedAtBottom(saved);
    // Keep the next message effect from pulling a restored reader to the end.
    lastDistance.current = saved && !savedAtBottom(saved) ? Math.max(saved.bottom, 500) : 0;
    restoring.current = Boolean(saved);
    if (!saved) {
      const node = scrollRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId]);

  useLayoutEffect(() => {
    if (restored.current || !hasMessages) return;
    const saved = savedRef.current;
    const node = scrollRef.current;
    if (!node) {
      restored.current = true;
      restoring.current = false;
      return () => stopHold();
    }
    if (!saved) {
      restored.current = true;
      restoring.current = false;
      node.scrollTop = node.scrollHeight;
      stopHold();
      holdRef.current = makeHold((onEnd) => holdBottom(node, onEnd));
      return () => stopHold();
    }

    let cancelled = false;
    const finish = (hold: ScrollHold | null) => {
      if (cancelled) {
        hold?.stop();
        return;
      }
      const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
      stick.current = bottom < 120;
      lastDistance.current = bottom;
      restored.current = true;
      restoring.current = false;
      stopHold();
      holdRef.current = hold;
    };
    const applySaved = () => {
      if (savedAtBottom(saved)) {
        stick.current = true;
        finish(makeHold((onEnd) => holdBottom(node, onEnd)));
        return true;
      }
      const hold = makeHold((onEnd) => holdAnchor(node, saved, onEnd));
      if (hold) {
        finish(hold);
        return true;
      }
      return false;
    };

    void (async () => {
      if (applySaved()) return;
      // The saved message can be older than the newest page. Keep the list at
      // the saved distance while that page arrives, so the first paint is not
      // the top of the chat; then walk back until the message is in the DOM.
      node.scrollTop = Math.min(saved.top, Math.max(0, node.scrollHeight - node.clientHeight));
      let pages = 0;
      while (!cancelled && pages < 12) {
        if (store.get().hasMore[channelId] === false) break;
        const height = node.scrollHeight;
        await loadOlderOnce();
        pages += 1;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (cancelled) return;
        if (applySaved()) return;
        if (node.scrollHeight === height) break;
      }
      if (cancelled) return;
      // The message was deleted or is too far back. Keep the old pixel position
      // clamped to what is loaded, rather than silently jumping to the bottom.
      if (savedAtBottom(saved)) {
        stick.current = true;
        finish(makeHold((onEnd) => holdBottom(node, onEnd)));
      } else {
        node.scrollTop = Math.min(saved.top, Math.max(0, node.scrollHeight - node.clientHeight));
        finish(null);
      }
    })();

    return () => {
      cancelled = true;
      stopHold();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, hasMessages]);

  // A safety net for a cancelled or slow restore: if the saved message is in
  // the list but the view is still elsewhere, put it back once the layout has
  // settled. Any real input cancels this, so it never fights the reader.
  useEffect(() => {
    const saved = savedRef.current;
    if (!saved?.anchorId || savedAtBottom(saved)) return;
    let stopped = false;
    let tries = 0;
    const stop = () => {
      stopped = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchstart', stop);
      window.removeEventListener('pointerdown', stop);
      window.removeEventListener('keydown', stop);
    };
    const tick = () => {
      if (stopped) return;
      if (restored.current) {
        stop();
        return;
      }
      const node = scrollRef.current;
      if (!node) return;
      const hold = makeHold((onEnd) => holdAnchor(node, saved, onEnd));
      if (hold) {
        const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
        stick.current = bottom < 120;
        lastDistance.current = bottom;
        restored.current = true;
        restoring.current = false;
        stopHold();
        holdRef.current = hold;
        stop();
      } else if (++tries > 14) {
        stop();
      }
    };
    window.addEventListener('wheel', stop, { passive: true, once: true });
    window.addEventListener('touchstart', stop, { passive: true, once: true });
    window.addEventListener('pointerdown', stop, { passive: true, once: true });
    window.addEventListener('keydown', stop, { once: true });
    const first = window.setTimeout(tick, 300);
    const timer = window.setInterval(tick, 350);
    return stop;
  }, [channelId]);

  useEffect(() => {
    const onLeave = () => saveScroll(`channel:${channelId}`, scrollRef.current);
    window.addEventListener('beforeunload', onLeave);
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onLeave);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
      window.removeEventListener('pagehide', onLeave);
      document.removeEventListener('visibilitychange', onLeave);
    };
  }, [channelId]);

  useLayoutEffect(() => {
    if (restoring.current || holdRef.current || loadingOlder.current) return;
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const wasAtBottom = stick.current && (distance < 120 || lastDistance.current < 120);
    stick.current = wasAtBottom;
    if (wasAtBottom) node.scrollTop = node.scrollHeight;
  }, [messages]);

  // A picture or GIF grows after the first scroll. If the reader was at the
  // bottom, keep them there instead of hiding the new picture below the fold.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const keepBottom = () => {
      if (stick.current && !holdRef.current) node.scrollTop = node.scrollHeight;
    };
    node.addEventListener('load', keepBottom, true);
    node.addEventListener('loadedmetadata', keepBottom, true);
    const observer = new ResizeObserver(keepBottom);
    for (const child of Array.from(node.children)) observer.observe(child);
    return () => {
      node.removeEventListener('load', keepBottom, true);
      node.removeEventListener('loadedmetadata', keepBottom, true);
      observer.disconnect();
    };
  }, [channelId, messages.length]);

  // A saved message asks for one row. Walk back through older pages until it
  // is in the list, then put it in the middle of the view.
  function jumpToMessage(messageId: string) {
    let cancelled = false;
    let pages = 0;
    const find = () => {
      if (cancelled) return;
      const node = scrollRef.current;
      if (!node) return;
      const target = node.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
      if (target) {
        stopHold();
        stick.current = false;
        target.scrollIntoView({ block: 'center' });
        target.classList.add('rounded-lg', 'ring-2', 'ring-tide-400/70');
        window.setTimeout(() => target.classList.remove('ring-2', 'ring-tide-400/70'), 2400);
        return;
      }
      if (pages++ < 8 && store.get().hasMore[channelId] !== false) {
        void loadOlderOnce().then(() => {
          window.requestAnimationFrame(find);
        });
      }
    };
    window.requestAnimationFrame(find);
    return () => {
      cancelled = true;
    };
  }

  // A message in another channel arrives with the channel: consume the jump
  // once its page is on screen.
  useEffect(() => {
    if (!hasMessages) return;
    const want = takeJump(channelId);
    if (!want) return;
    return jumpToMessage(want.messageId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, hasMessages]);

  // A saved message in the channel already open changes no state, so the
  // panel sends this event instead. It works without a reload or a re-open.
  useEffect(() => {
    const onJump = () => {
      if (!store.get().messages[channelId]?.length) return;
      const want = takeJump(channelId);
      if (want) jumpToMessage(want.messageId);
    };
    window.addEventListener('cove:jump-message', onJump);
    return () => window.removeEventListener('cove:jump-message', onJump);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId]);

  function onScroll() {
    if (restoring.current) return;
    if (holdRef.current) {
      if (holdRef.current.isCurrent()) return;
      stopHold();
    }
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    stick.current = distance < 120;
    lastDistance.current = distance;
    setShowJump(distance > 420);
    saveScroll(`channel:${channelId}`, node);
    if (node.scrollTop < 60 && hasMore && !loadingOlder.current) {
      const previous = node.scrollHeight;
      void loadOlderOnce().then(() => {
        requestAnimationFrame(() => {
          const target = scrollRef.current;
          if (!target) return;
          target.scrollTop += target.scrollHeight - previous;
        });
      });
    }
  }

  const canModerate = role === 'owner' || role === 'admin';
  const channelName = guild?.channels.find((entry) => entry.id === channelId)?.name ?? 'channel';

  const beforeRender = scrollRef.current;
  if (beforeRender && !restoring.current && !holdRef.current) {
    lastDistance.current =
      beforeRender.scrollHeight - beforeRender.scrollTop - beforeRender.clientHeight;
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="h-full overflow-y-auto overflow-x-hidden px-2 pb-4 pt-2"
      >
        {messages.length === 0 ? (
          loading ? (
            <MessageSkeleton />
          ) : error ? (
            <MessageError
              message={error}
              onRetry={() => void loadMessages(channelId, false, true)}
            />
          ) : (
            <div className="flex h-full flex-col justify-end gap-2 px-3 pb-2 sm:px-4">
              <div className="flex h-[68px] w-[68px] items-center justify-center rounded-full bg-[#41434a] text-white">
                <Hash size={40} strokeWidth={2} />
              </div>
              <h2 className="mt-2 text-[28px] font-bold leading-9 text-white sm:text-[32px]">
                Welcome to #{channelName}!
              </h2>
              <p className="max-w-md text-[15px] leading-6 text-[#b5bac1] sm:text-[16px]">
                This is the start of the #{channelName} channel. Say hello, share a link, or
                open a voice room and talk.
              </p>
              {guild ? (
                <button
                  type="button"
                  onClick={() => openModal({ kind: 'invite' })}
                  className="mt-1 inline-flex min-h-[38px] w-fit items-center gap-1.5 rounded-[3px] bg-tide-400 px-4 text-sm font-medium text-white transition hover:bg-tide-500"
                >
                  <UserPlus size={16} /> Invite someone
                </button>
              ) : null}
            </div>
          )
        ) : (
          messages.map((message, index) => {
            const previous = messages[index - 1];
            const newDay = !previous || !sameDay(previous.createdAt, message.createdAt);
            const grouped =
              Boolean(previous) &&
              !newDay &&
              previous.authorId === message.authorId &&
              message.createdAt - previous.createdAt < 7 * 60_000;
            const member = memberById.get(message.authorId) ?? null;
            const isOwn = currentUserId === message.authorId;

            return (
              <div key={message.id} data-message-id={message.id}>
                {newDay ? <DayDivider at={message.createdAt} /> : null}
                <MessageRow
                  message={message}
                  member={member}
                  grouped={grouped}
                  isOwn={isOwn}
                  canDelete={isOwn || canModerate}
                  canPin={canPin}
                  reactionRoles={reactionRoles[message.id] ?? NO_REACTION_ROLES}
                  knownMentions={knownMentions}
                  currentUserId={currentUserId}
                  editing={editingId === message.id}
                  onStartEdit={() => setEditingId(message.id)}
                  onStopEdit={() => setEditingId(null)}
                  onReply={() =>
                    onReply({
                      id: message.id,
                      authorName: member?.displayName ?? 'someone',
                      content: message.content.slice(0, 80),
                    })
                  }
                  onOpenThread={() => onOpenThread(message)}
                />
              </div>
            );
          })
        )}
      </div>

      {showJump ? (
        <button
          type="button"
          onClick={() => {
            const node = scrollRef.current;
            if (node) node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
          }}
          className="absolute bottom-4 right-4 rounded-full border border-ink-600 bg-ink-750/95 px-3 py-1.5 text-xs font-medium text-slate-200 shadow-panel backdrop-blur hover:bg-ink-700"
        >
          Jump to now
        </button>
      ) : null}
    </div>
  );
}

/** A failed read must offer a way back, not look like an empty channel. */
function MessageError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center"
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-ink-700 text-amber-300">
        !
      </div>
      <p className="font-display text-lg font-semibold text-white">Messages did not load.</p>
      <p className="max-w-xs text-sm text-slate-500">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-[3px] bg-tide-400 px-4 py-2 text-sm font-medium text-white transition hover:bg-tide-500"
      >
        Try again
      </button>
    </div>
  );
}

/** A calm placeholder for a channel whose first page is still in the air. */
function MessageSkeleton() {
  return (
    <div role="status" aria-label="Loading messages" className="animate-pulse space-y-5 px-1 py-3">
      {[0, 1, 2, 3, 4, 5].map((row) => (
        <div key={row} className="flex items-start gap-3">
          <div className="h-9 w-9 shrink-0 rounded-full bg-ink-700" />
          <div className="min-w-0 flex-1 space-y-2 pt-1">
            <div className="h-2.5 w-24 rounded bg-ink-700" />
            <div className={`h-3 rounded bg-ink-750 ${row % 2 ? 'w-2/3' : 'w-5/6'}`} />
            {row % 3 === 0 ? <div className="h-3 w-1/2 rounded bg-ink-750" /> : null}
          </div>
        </div>
      ))}
      <span className="sr-only">Loading messages…</span>
    </div>
  );
}
