import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DirectMessage, GuildMember, Message } from '../../lib/types';
import { buildMentionSet } from '../../lib/mentions';
import { store, useApp } from '../../lib/store';
import { takeJump } from '../../lib/jump';
import { Avatar } from '../ui';
import { MessageRow, sameDay } from '../chat';
import { DayDivider } from '../chat/dayDivider';
import { NO_MESSAGES, asMember, dmAvatarMember, dmMembersOf, dmTitle } from './shared';
import {
  holdAnchor,
  holdBottom,
  readScroll,
  saveScroll,
  savedAtBottom,
  type SavedScroll,
  type ScrollHold,
} from '../../lib/scrollMemory';

/** The messages of one conversation, with pictures, edit and delete. */
export function DmMessageList({ dmId, dm }: { dmId: string; dm: DirectMessage }) {
  const messages = useApp((state) => state.dmMessages[dmId] ?? NO_MESSAGES);
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const own = useApp((state) => state.user);
  const [editingId, setEditingId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Distance from the bottom before this render. A programmatic scroll or a
  // missed scroll event must not turn a reader into a jump-to-bottom.
  const lastDistance = useRef(0);
  const restored = useRef(false);
  const restoring = useRef(false);
  const holdRef = useRef<ScrollHold | null>(null);
  const savedRef = useRef<SavedScroll | null>(null);
  const hasMore = useRef(true);
  const loadingOlder = useRef(false);
  const olderRun = useRef<Promise<boolean> | null>(null);
  const hasMessages = messages.length > 0;

  const peer = dm.peer;
  const isGroup = Boolean(dm.isGroup);
  const title = dmTitle(dm, own?.id);
  const members: GuildMember[] = [];
  for (const person of [...(own ? [own] : []), ...dmMembersOf(dm, own)]) {
    if (!members.some((entry) => entry.id === person.id)) members.push(asMember(person));
  }
  const knownMentions = useMemo(
    () => buildMentionSet(null, members, peer),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dm, own],
  );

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
        stopHold();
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
    stopHold();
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
      const node = scrollRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dmId]);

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
      // Hold the saved distance while older pages load, so refresh never paints
      // the top of the conversation first.
      node.scrollTop = Math.min(saved.top, Math.max(0, node.scrollHeight - node.clientHeight));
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
    if (restoring.current || holdRef.current || loadingOlder.current) return;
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
  }, [dmId, messages.length]);

  const beforeRender = scrollRef.current;
  if (beforeRender && !restoring.current && !holdRef.current) {
    lastDistance.current =
      beforeRender.scrollHeight - beforeRender.scrollTop - beforeRender.clientHeight;
  }

  return (
    <div className="min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={() => {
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
          saveScroll(`dm:${dmId}`, node);
          if (node.scrollTop < 60 && !loadingOlder.current) void loadOlderOnScroll();
        }}
        className="h-full overflow-y-auto overflow-x-hidden px-2 pb-4 pt-2"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
            {isGroup || !peer ? (
              <>
                <Avatar
                  name={title}
                  color={dmAvatarMember(dm, own?.id)?.avatarColor ?? '#5865f2'}
                  size={80}
                  src={null}
                />
                <h2 className="mt-3 text-[20px] font-bold leading-6 text-white">{title}</h2>
                <p className="max-w-md text-[15px] leading-6 text-ink-400">
                  This is the start of your group conversation with{' '}
                  {members
                    .filter((member) => member.id !== own?.id)
                    .map((member) => member.displayName)
                    .join(', ') || 'your friends'}
                  . Send a message to get things going.
                </p>
              </>
            ) : (
              <>
                <Avatar
                  name={peer.displayName}
                  color={peer.avatarColor}
                  size={80}
                  src={peer.avatarUrl}
                />
                <h2 className="mt-3 text-[20px] font-bold leading-6 text-white">
                  {peer.displayName}
                </h2>
                <p className="max-w-md text-[15px] leading-6 text-ink-400">
                  This is the start of your direct message history with @{peer.username}. Send a
                  message to get the conversation going.
                </p>
              </>
            )}
          </div>
        ) : (
          messages.map((message, index) => {
            const previous = messages[index - 1];
            const newDay = !previous || !sameDay(previous.createdAt, message.createdAt);
            const grouped =
              Boolean(previous) &&
              !newDay &&
              previous.authorId === message.authorId &&
              message.createdAt - previous.createdAt < 7 * 60_000;
            const member =
              members.find((entry) => entry.id === message.authorId) ??
              (message.author ? asMember(message.author) : null);

            return (
              <div key={message.id} data-message-id={message.id}>
                {newDay ? <DayDivider at={message.createdAt} /> : null}
                <MessageRow
                  message={message}
                  member={member}
                  grouped={grouped}
                  isOwn={currentUserId === message.authorId}
                  canDelete={currentUserId === message.authorId}
                  knownMentions={knownMentions}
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
