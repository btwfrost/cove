import { useEffect, useMemo, useState } from 'react';
import { Hash, UserPlus } from 'lucide-react';
import { guildById, openModal, store, useApp } from '../../lib/store';
import { takeJump } from '../../lib/jump';
import { loadMessages, loadOlder, type ReplyTarget } from '../../lib/chat';
import type { GuildMember, Message, ReactionRole } from '../../lib/types';
import { buildMentionSet } from '../../lib/mentions';
import { useScrollRestore } from '../../lib/useScrollRestore';
import { MessageRow } from './messageRow';
import { MessageSkeleton } from './messageSkeleton';
import { DayDivider, sameDay } from './dayDivider';

const NO_MESSAGES: Message[] = [];
const NO_MEMBERS: GuildMember[] = [];
const NO_REACTION_ROLES: ReactionRole[] = [];

export function MessageList({
  channelId,
  loading,
  error,
  canPin,
  canManageMessages,
  canManageRoles,
  reactionRoles,
  onReply,
  onOpenThread,
}: {
  channelId: string;
  loading: boolean;
  error: string | null;
  canPin: boolean;
  canManageMessages: boolean;
  canManageRoles: boolean;
  reactionRoles: Record<string, ReactionRole[]>;
  onReply: (target: ReplyTarget) => void;
  onOpenThread: (message: Message) => void;
}) {
  const messages = useApp((state) => state.messages[channelId] ?? NO_MESSAGES);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const members = guild?.members ?? NO_MEMBERS;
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
  const [showJump, setShowJump] = useState(false);
  const hasMessages = messages.length > 0;
  const { scrollRef, stick, stopHold, loadOlderOnce, handleScroll } = useScrollRestore({
    id: `channel:${channelId}`,
    hasMessages,
    messages,
    loadOlder: () => loadOlder(channelId),
    canLoadOlder: () => store.get().hasMore[channelId] !== false,
    onReset: () => setEditingId(null),
    onDistance: (distance) => setShowJump(distance > 420),
  });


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

  const channelName = guild?.channels.find((entry) => entry.id === channelId)?.name ?? 'channel';

  return (
    <div data-message-list className="relative min-h-0 flex-1">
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
            <MessageError
              message={error}
              onRetry={() => void loadMessages(channelId, false, true)}
            />
          ) : (
            <div className="flex h-full flex-col justify-end gap-2 px-3 pb-2 sm:px-4">
              <div className="flex h-[68px] w-[68px] items-center justify-center rounded-full border border-tide-400/30 bg-ink-750 text-tide-300 shadow-[0_0_34px_-10px_rgba(255,176,32,0.5)]">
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
                  canDelete={isOwn || canManageMessages}
                  canPin={canPin}
                  canManageRoles={canManageRoles}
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
          Jump to Present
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
