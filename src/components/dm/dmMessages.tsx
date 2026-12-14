import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dayLabel } from '../../lib/time';
import type { GuildMember, Message, User } from '../../lib/types';
import { buildMentionSet } from '../../lib/mentions';
import { store, useApp } from '../../lib/store';
import { takeJump } from '../../lib/jump';
import { Avatar, Banner } from '../ui';
import { MessageRow, sameDay } from '../chat';
import { NO_MESSAGES, asMember } from './shared';
import {
  holdAnchor,
  holdBottom,
  readScroll,
  saveScroll,
  savedAtBottom,
  type SavedScroll,
} from '../../lib/scrollMemory';

/** The messages of one conversation, with pictures, edit and delete. */
export function DmMessageList({ dmId, peer }: { dmId: string; peer: User }) {
  const messages = useApp((state) => state.dmMessages[dmId] ?? NO_MESSAGES);
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const own = useApp((state) => state.user);
  const presence = useApp((state) => state.presence);
  const [editingId, setEditingId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Distance from the bottom before this render. A programmatic scroll or a
  // missed scroll event must not turn a reader into a jump-to-bottom.
  const lastDistance = useRef(0);
  const restored = useRef(false);
  const restoring = useRef(false);
  const savedRef = useRef<SavedScroll | null>(null);
  const hasMore = useRef(true);
  const loadingOlder = useRef(false);
  const olderRun = useRef<Promise<boolean> | null>(null);
  const hasMessages = messages.length > 0;

  const members: GuildMember[] = own ? [asMember(own), asMember(peer)] : [asMember(peer)];
  const knownMentions = useMemo(() => buildMentionSet(null, null, peer), [peer]);

  /** One page of older direct messages. */
  async function fetchOlderDm() {
    const current = store.get().dmMessages[dmId] ?? [];
    const before = current[0]?.createdAt;
    if (!before || !hasMore.current) return false;
    try {
      const response = await fetch(`/api/dms/${dmId}/messages?before=${before}`, {
        credentials: 'same-origin',
      });
      if (!response.ok) return false;
      const data = (await response.json()) as { messages: Message[]; hasMore?: boolean };
      const older = (data.messages ?? []).map((message) => ({ ...message, dmId }));
      if (!older.length) {
        hasMore.current = false;
        return false;
      }
      store.set((snapshot) => ({
        dmMessages: {
          ...snapshot.dmMessages,
          [dmId]: [...older, ...(snapshot.dmMessages[dmId] ?? [])],
        },
      }));
      if (data.hasMore === false) hasMore.current = false;
      return true;
    } catch {
      return false;
    }
  }

  /** Put a saved message in the middle of the view, loading older pages. */
  function jumpToDmMessage(messageId: string) {
    let cancelled = false;
    let pages = 0;
    const find = () => {
      if (cancelled) return;
      const node = scrollRef.current;
      if (!node) return;
      const target = node.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
      if (target) {
        stick.current = false;
        target.scrollIntoView({ block: 'center' });
        target.classList.add('rounded-lg', 'ring-2', 'ring-tide-400/70');
        window.setTimeout(() => target.classList.remove('ring-2', 'ring-tide-400/70'), 2400);
        return;
      }
      if (pages++ < 8 && hasMore.current) {
        void loadOlderDm().then(() => window.requestAnimationFrame(find));
      }
    };
    window.requestAnimationFrame(find);
    return () => {
      cancelled = true;
    };
  }

  function loadOlderDm() {
    if (olderRun.current) return olderRun.current;
    loadingOlder.current = true;
    const run = fetchOlderDm().finally(() => {
      loadingOlder.current = false;
      if (olderRun.current === run) olderRun.current = null;
    });
    olderRun.current = run;
    return run;
  }

  // A save from another conversation arrives with the thread: wait for its
  // first page, then find the row. An open thread uses the event below.
  useEffect(() => {
    if (!hasMessages) return;
    const want = takeJump(`dm:${dmId}`);
    if (!want) return;
    return jumpToDmMessage(want.messageId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dmId, hasMessages]);

  useEffect(() => {
    const onJump = () => {
      const want = takeJump(`dm:${dmId}`);
      if (want) jumpToDmMessage(want.messageId);
    };
    window.addEventListener('cove:jump-message', onJump);
    return () => window.removeEventListener('cove:jump-message', onJump);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dmId]);

  async function loadOlderOnScroll() {
    if (restoring.current || loadingOlder.current || !hasMore.current) return;
    const node = scrollRef.current;
    if (!node) return;
    loadingOlder.current = true;
    const previous = node.scrollHeight;
    const loaded = await loadOlderDm();
    loadingOlder.current = false;
    if (!loaded) return;
    requestAnimationFrame(() => {
      const target = scrollRef.current;
      if (target) target.scrollTop += target.scrollHeight - previous;
    });
  }

  useLayoutEffect(() => {
    setEditingId(null);
    restored.current = false;
    hasMore.current = true;
    loadingOlder.current = false;
    olderRun.current = null;
    const saved = readScroll(`dm:${dmId}`);
    savedRef.current = saved;
    stick.current = !saved || savedAtBottom(saved);
    lastDistance.current = saved && !savedAtBottom(saved) ? Math.max(saved.bottom, 500) : 0;
    restoring.current = Boolean(saved);
    if (!saved) {
      restored.current = true;
      const node = scrollRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    }
  }, [dmId]);

  useLayoutEffect(() => {
    if (restored.current || !hasMessages) return;
    const saved = savedRef.current;
    const node = scrollRef.current;
    if (!saved || !node) {
      restored.current = true;
      restoring.current = false;
      return;
    }

    let cancelled = false;
    const finish = () => {
      if (cancelled) return;
      const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
      stick.current = bottom < 120;
      lastDistance.current = bottom;
      restored.current = true;
      restoring.current = false;
    };
    const applySaved = () => {
      if (savedAtBottom(saved)) {
        stick.current = true;
        holdBottom(node);
        finish();
        return true;
      }
      if (holdAnchor(node, saved)) {
        finish();
        return true;
      }
      return false;
    };

    void (async () => {
      if (applySaved()) return;
      let pages = 0;
      while (!cancelled && pages < 12) {
        const height = node.scrollHeight;
        const loaded = await loadOlderDm();
        pages += 1;
        if (!loaded) break;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (cancelled) return;
        if (applySaved()) return;
        if (node.scrollHeight === height) break;
      }
      if (cancelled) return;
      if (savedAtBottom(saved)) {
        stick.current = true;
        holdBottom(node);
      } else {
        node.scrollTop = Math.min(saved.top, Math.max(0, node.scrollHeight - node.clientHeight));
      }
      finish();
    })();

    return () => {
      cancelled = true;
    };
  }, [dmId, hasMessages]);

  // The same safety net as a channel: if the saved message is present after a
  // slow restore, put it back once. Real input cancels it.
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
      if (holdAnchor(node, saved)) {
        const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
        stick.current = bottom < 120;
        lastDistance.current = bottom;
        restored.current = true;
        restoring.current = false;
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
  }, [dmId]);

  useEffect(() => {
    const onLeave = () => saveScroll(`dm:${dmId}`, scrollRef.current);
    window.addEventListener('beforeunload', onLeave);
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onLeave);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
      window.removeEventListener('pagehide', onLeave);
      document.removeEventListener('visibilitychange', onLeave);
    };
  }, [dmId]);

  useLayoutEffect(() => {
    if (restoring.current || loadingOlder.current) return;
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const wasAtBottom = stick.current && (distance < 120 || lastDistance.current < 120);
    stick.current = wasAtBottom;
    if (wasAtBottom) node.scrollTop = node.scrollHeight;
  }, [messages]);

  // Keep the newest picture in view when it finishes loading.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const keepBottom = () => {
      if (stick.current) node.scrollTop = node.scrollHeight;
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
  }, [dmId, messages.length]);

  const beforeRender = scrollRef.current;
  if (beforeRender && !restoring.current) {
    lastDistance.current =
      beforeRender.scrollHeight - beforeRender.scrollTop - beforeRender.clientHeight;
  }

  return (
    <div className="min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={() => {
          if (restoring.current) return;
          const node = scrollRef.current;
          if (!node) return;
          const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
          stick.current = distance < 120;
          lastDistance.current = distance;
          saveScroll(`dm:${dmId}`, node);
          if (node.scrollTop < 60 && !loadingOlder.current) void loadOlderOnScroll();
        }}
        className="h-full overflow-y-auto overflow-x-hidden px-3 pb-4 pt-4 sm:px-5"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="w-full max-w-sm overflow-hidden rounded-2xl border border-ink-700/60">
              <Banner src={peer.bannerUrl} color={peer.avatarColor} height={82} />
            </div>
            <Avatar
              name={peer.displayName}
              color={peer.avatarColor}
              size={56}
              src={peer.avatarUrl}
            />
            <p className="font-display text-lg font-semibold text-white">{peer.displayName}</p>
            <p className="max-w-xs text-sm text-slate-500">
              This is the start of your conversation with @{peer.username}.
            </p>
          </div>
        ) : (
          messages.map((message, index) => {
            const previous = messages[index - 1];
            const newDay = !previous || !sameDay(previous.createdAt, message.createdAt);
            const grouped =
              Boolean(previous) &&
              !newDay &&
              previous.authorId === message.authorId &&
              message.createdAt - previous.createdAt < 5 * 60_000;
            const member = members.find((entry) => entry.id === message.authorId) ?? null;

            return (
              <div key={message.id} data-message-id={message.id}>
                {newDay ? (
                  <div className="my-4 flex items-center gap-3">
                    <div className="h-px flex-1 bg-ink-700" />
                    <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      {dayLabel(message.createdAt)}
                    </span>
                    <div className="h-px flex-1 bg-ink-700" />
                  </div>
                ) : null}
                <MessageRow
                  message={message}
                  member={member}
                  grouped={grouped}
                  isOwn={currentUserId === message.authorId}
                  canDelete={currentUserId === message.authorId}
                  knownMentions={knownMentions}
                  offline={(presence[message.authorId] ?? 'offline') === 'offline'}
                  currentUserId={currentUserId}
                  editing={editingId === message.id}
                  onStartEdit={() => setEditingId(message.id)}
                  onStopEdit={() => setEditingId(null)}
                />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
