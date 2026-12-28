import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  Bookmark,
  Gem,
  Hash,
  HelpCircle,
  Lock,
  MessagesSquare,
  Pin,
  Radio,
  Search,
  UserPlus,
  Users,
  Volume2,
} from 'lucide-react';
import { channelById, guildById, openModal, store, useApp } from '../lib/store';
import {
  cancelWarmReads,
  loadMessages,
  loadReactionRoles,
  refreshChannelAccess,
  warmGuildChannels,
  type ReplyTarget,
} from '../lib/chat';
import type { ReactionRole } from '../lib/types';
import { fullStamp } from '../lib/time';
import { useNow } from '../lib/useNow';
import { EmptyState, Logo } from './ui';
import { MessageList } from './chat/messageList';
import { Composer } from './chat/composer';
import { ThreadPanel } from './chat/threadPanel';
import { PinnedPanel } from './chat/pinnedPanel';
import { SavedPanel } from './chat/savedPanel';
import { VoiceStage } from './chat/voiceStage';
import { ForumView } from './forum';
import { Palette } from './Palette';
import { Onboarding } from './onboarding';

export { sameDay } from './chat/dayDivider';
export { MessageRow } from './chat/messageRow';

const NO_REACTION_ROLES: ReactionRole[] = [];

/** Ask the open message box to put "@name " at the caret. */
export function mention(name: string) {
  window.dispatchEvent(new CustomEvent('cove:mention', { detail: { name } }));
}

export function ChatView() {
  const channel = useApp((state) => channelById(state, state.activeChannelId)?.channel ?? null);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const activeGuild = guild;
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
  const canCreatePolls = useApp(
    (state) =>
      state.canCreatePolls[state.activeChannelId ?? ''] ??
      (guild?.role === 'owner' ||
        guild?.role === 'admin' ||
        Boolean(myMember?.permissions?.includes('createPolls'))),
  );
  const canPin = useApp(
    (state) =>
      state.canPin[state.activeChannelId ?? ''] ??
      (guild?.role === 'owner' ||
        guild?.role === 'admin' ||
        Boolean(myMember?.permissions?.includes('pinMessages'))),
  );
  const canManageMessages = useApp(
    (state) =>
      state.canManageMessages[state.activeChannelId ?? ''] ??
      (guild?.role === 'owner' ||
        guild?.role === 'admin' ||
        Boolean(myMember?.permissions?.includes('manageMessages'))),
  );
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
    if (channel && channel.type === 'forum') void refreshChannelAccess(channel.id);
  }, [channel?.id, channel?.type]);

  useEffect(() => {
    if (channel?.type === 'text') void loadReactionRoles(channel.id);
  }, [channel?.id, channel?.type]);

  // Warm the other channels once the open one has had the connection. A
  // channel switch restarts the queue after the new open read.
  useEffect(() => {
    if (guildId) warmGuildChannels(guildId);
  }, [guildId, channel?.id]);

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
    <div data-chat-view className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header data-chat-header className="chat-header flex h-12 shrink-0 items-center gap-2 bg-ink-800 px-3 shadow-[0_1px_0_rgba(0,0,0,0.2)] sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded p-1.5 text-ink-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back to channels"
        >
          <ArrowLeft size={20} />
        </button>
        {channel.type === 'voice' || channel.type === 'stage' ? (
          channel.type === 'stage' ? (
            <Radio size={24} className="shrink-0 text-[#80848e]" />
          ) : (
            <Volume2 size={24} className="shrink-0 text-[#80848e]" />
          )
        ) : channel.type === 'forum' ? (
          <MessagesSquare size={22} className="shrink-0 text-[#80848e]" />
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
            className="chat-search-hint hidden h-6 min-w-[200px] items-center gap-1.5 rounded-[4px] bg-ink-900 px-1.5 text-[13px] text-ink-500 transition hover:bg-ink-750 hover:text-[#dbdee1] lg:flex"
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

      {channel.type === 'voice' || channel.type === 'stage' ? (
        <VoiceStage
          channelId={channel.id}
          name={channel.name}
          topic={channel.topic}
          stage={channel.type === 'stage'}
        />
      ) : channel.type === 'forum' ? (
        <ForumView channel={channel} />
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <Onboarding />
            <MessageList
              channelId={channel.id}
              loading={loadingMessages}
              error={messagesError}
              canPin={canPin}
              canManageMessages={canManageMessages}
              canManageRoles={guild?.role === 'owner'}
              reactionRoles={rolesByMessage}
              onReply={setReplyTo}
              onOpenThread={(message) => setThreadId(message.id)}
            />
            {activeGuild?.screeningRequired ? (
              <div
                role="status"
                className="flex items-start gap-2 border-t border-amber-400/20 bg-amber-400/[0.06] px-4 py-3 text-xs leading-relaxed text-amber-100"
              >
                <Lock size={13} className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1">
                  {activeGuild.reviewPending
                    ? 'Your join request is waiting for approval.'
                    : 'Accept the server rules to post in this server.'}
                </span>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('cove:open-onboarding'))}
                  className="shrink-0 rounded bg-amber-300 px-2.5 py-1 text-xs font-semibold text-ink-900 transition hover:bg-amber-200"
                >
                  {activeGuild.reviewPending ? 'View status' : 'Read the rules'}
                </button>
              </div>
            ) : timedOut ? (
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
                canPoll={canCreatePolls}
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
          canPin={canPin}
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
