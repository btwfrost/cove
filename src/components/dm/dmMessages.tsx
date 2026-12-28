import { useEffect, useMemo, useRef, useState } from 'react';
import type { DirectMessage, GuildMember, Message } from '../../lib/types';
import { buildMentionSet } from '../../lib/mentions';
import { store, useApp } from '../../lib/store';
import { loadDmMessages } from '../../lib/dmChat';
import { takeJump } from '../../lib/jump';
import { Avatar } from '../ui';
import { MessageRow, sameDay } from '../chat';
import { DayDivider } from '../chat/dayDivider';
import { MessageSkeleton } from '../chat/messageSkeleton';
import { NO_MESSAGES, asMember, dmAvatarMember, dmMembersOf, dmTitle } from './shared';
import { useScrollRestore } from '../../lib/useScrollRestore';

/** The messages of one conversation, with pictures, edit and delete. */
export function DmMessageList({ dmId, dm }: { dmId: string; dm: DirectMessage }) {
  const messages = useApp((state) => state.dmMessages[dmId] ?? NO_MESSAGES);
  const error = useApp((state) => state.dmMessagesError[dmId] ?? '');
  const loading = useApp(
    (state) =>
      state.dmMessagesLoading[dmId] === true ||
      (!state.dmMessages[dmId] && !state.dmMessagesError[dmId]),
  );
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const own = useApp((state) => state.user);
  const [editingId, setEditingId] = useState<string | null>(null);
  const hasMore = useRef(true);
  const hasMessages = messages.length > 0;
  const { scrollRef, stick, stopHold, loadOlderOnce, handleScroll } = useScrollRestore({
    id: `dm:${dmId}`,
    hasMessages,
    messages,
    loadOlder: fetchOlderDm,
    canLoadOlder: () => hasMore.current,
    onReset: () => {
      setEditingId(null);
      hasMore.current = true;
    },
  });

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
        void loadOlderOnce().then(() => window.requestAnimationFrame(find));
      }
    };
    window.requestAnimationFrame(find);
    return () => {
      cancelled = true;
    };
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
      if (!store.get().dmMessages[dmId]?.length) return;
      const want = takeJump(`dm:${dmId}`);
      if (want) jumpToDmMessage(want.messageId);
    };
    window.addEventListener('cove:jump-message', onJump);
    return () => window.removeEventListener('cove:jump-message', onJump);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dmId]);

  return (
    <div data-message-list className="min-h-0 flex-1">
      <div
        ref={scrollRef}
        data-message-scroller
        onScroll={handleScroll}
        className="h-full overflow-y-auto overflow-x-hidden px-2 pb-4 pt-2"
      >
        {messages.length === 0 ? (
          loading ? (
            <MessageSkeleton />
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
              <p className="max-w-md text-sm leading-relaxed text-rose-200">{error}</p>
              <button
                type="button"
                onClick={() => void loadDmMessages(dmId)}
                className="rounded-[4px] border border-ink-600 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-ink-500 hover:text-white"
              >
                Try again
              </button>
            </div>
          ) : (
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
