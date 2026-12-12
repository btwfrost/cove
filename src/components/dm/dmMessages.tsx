import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { dayLabel } from '../../lib/time';
import type { GuildMember, User } from '../../lib/types';
import { useApp } from '../../lib/store';
import { Avatar, Banner } from '../ui';
import { MessageRow, sameDay } from '../chat';
import { NO_MESSAGES, asMember } from './shared';
import { readScroll, saveScroll } from '../../lib/scrollMemory';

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

  const members: GuildMember[] = own ? [asMember(own), asMember(peer)] : [asMember(peer)];

  useLayoutEffect(() => {
    setEditingId(null);
    restored.current = false;
    const saved = readScroll(`dm:${dmId}`);
    stick.current = !saved;
    lastDistance.current = saved ? Math.max(saved.bottom, 500) : 0;
    const node = scrollRef.current;
    if (!saved && node) node.scrollTop = node.scrollHeight;
  }, [dmId]);

  useLayoutEffect(() => {
    if (restored.current || messages.length === 0) return;
    const node = scrollRef.current;
    if (!node) return;
    const saved = readScroll(`dm:${dmId}`);
    if (saved && saved.bottom >= 120) node.scrollTop = saved.top;
    else node.scrollTop = node.scrollHeight;
    stick.current = !saved || saved.bottom < 120;
    lastDistance.current = node.scrollHeight - node.scrollTop - node.clientHeight;
    restored.current = true;
  }, [dmId, messages.length]);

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
    const node = scrollRef.current;
    if (!node) return;
    const wasAtBottom = stick.current || lastDistance.current < 120;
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
  if (beforeRender) {
    lastDistance.current =
      beforeRender.scrollHeight - beforeRender.scrollTop - beforeRender.clientHeight;
  }

  return (
    <div className="min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={() => {
          const node = scrollRef.current;
          if (!node) return;
          stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
          saveScroll(`dm:${dmId}`, node);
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
              <div key={message.id}>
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
                  presences={presence}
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
