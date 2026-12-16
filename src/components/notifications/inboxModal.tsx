import { useEffect, useState } from 'react';
import { Bell, CheckCheck, Reply, UserPlus } from 'lucide-react';
import { api } from '../../lib/api';
import {
  closeModal,
  refreshDms,
  refreshFriends,
  setActiveChannel,
  setActiveDm,
  toast,
  unreadChannelRows,
  useApp,
} from '../../lib/store';
import { markDmRead, markRead } from '../../lib/chat';
import type { FriendLink, MentionItem, ReplyItem } from '../../lib/types';
import { Modal } from '../ui';
import { InboxMentions } from './inboxMentions';
import { InboxReplies } from './inboxReplies';
import { InboxRequests } from './inboxRequests';
import { InboxUnread } from './inboxUnread';

/** Mentions, friend requests and unread conversations in one place. */
export function InboxModal() {
  const [tab, setTab] = useState<'mentions' | 'replies' | 'requests' | 'unread'>('mentions');
  const [items, setItems] = useState<MentionItem[] | null>(null);
  const [mentionUnread, setMentionUnread] = useState(0);
  const [replies, setReplies] = useState<ReplyItem[] | null>(null);
  const [replyUnread, setReplyUnread] = useState(0);
  const [requests, setRequests] = useState<FriendLink[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const guilds = useApp((state) => state.guilds);
  const dms = useApp((state) => state.dms);
  const selfId = useApp((state) => state.user?.id ?? null);
  const unread = dms.filter((entry) => entry.unread > 0);
  const unreadChannels = useApp((state) => unreadChannelRows(state));

  useEffect(() => {
    let alive = true;
    api
      .mentions()
      .then(({ mentions, unread: unreadMentions }) => {
        if (!alive) return;
        setItems(mentions);
        setMentionUnread(unreadMentions);
        // Opening the list is reading it. The unread dots go away, the rows stay.
        if (mentions.some((row) => !row.readAt)) {
          setMentionUnread(0);
          void api.markMentionsRead().catch(() => undefined);
        }
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not load mentions.');
      });
    api
      .replies()
      .then(({ replies: rows, unread: unreadReplies }) => {
        if (!alive) return;
        setReplies(rows);
        setReplyUnread(unreadReplies);
      })
      .catch((err: unknown) => {
        if (alive) toast(err instanceof Error ? err.message : 'Could not load replies.', 'error');
      });
    api
      .friends()
      .then((friends) => {
        if (alive) setRequests(friends.incoming);
      })
      .catch((err: unknown) => {
        if (alive) toast(err instanceof Error ? err.message : 'Could not load friend requests.', 'error');
      });
    void refreshDms();
    return () => {
      alive = false;
    };
  }, []);

  function openChannelAt(guildId: string, channelId: string) {
    setActiveChannel(guildId, channelId);
    void import('../../lib/chat').then((mod) => mod.loadMessages(channelId));
    closeModal();
  }

  function openMention(item: MentionItem) {
    const guild = guilds.find((entry) => entry.id === item.guildId);
    if (!guild) {
      toast('You are no longer in that server.', 'error');
      return;
    }
    openChannelAt(item.guildId, item.channelId);
  }

  async function answer(request: FriendLink, accept: boolean) {
    try {
      if (accept) await api.acceptFriend(request.user.id);
      else await api.declineFriend(request.user.id);
      setRequests((list) => (list ?? []).filter((row) => row.user.id !== request.user.id));
      await refreshFriends();
      toast(
        accept ? `You and ${request.user.displayName} are friends.` : 'Friend request declined.',
        accept ? 'success' : 'info',
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not answer that request.', 'error');
    }
  }

  // Opening the Replies tab is reading the list. The rows stay, the dot goes.
  useEffect(() => {
    if (tab !== 'replies' || replyUnread === 0) return;
    const at = Date.now();
    setReplyUnread(0);
    setReplies((list) => (list ?? []).map((row) => (row.readAt ? row : { ...row, readAt: at })));
    void api.markRepliesRead().catch(() => undefined);
  }, [tab, replyUnread]);

  /** Clears mentions, replies, channels and direct messages in one go. */
  function markAllRead() {
    for (const row of unreadChannels) markRead(row.channelId);
    for (const entry of unread) markDmRead(entry.dm.id);
    if (mentionUnread > 0) {
      const at = Date.now();
      setMentionUnread(0);
      setItems((list) => (list ?? []).map((row) => (row.readAt ? row : { ...row, readAt: at })));
    }
    if (replyUnread > 0) {
      const at = Date.now();
      setReplyUnread(0);
      setReplies((list) => (list ?? []).map((row) => (row.readAt ? row : { ...row, readAt: at })));
    }
    void api.markMentionsRead().catch(() => undefined);
    void api.markRepliesRead().catch(() => undefined);
    toast('Inbox marked as read.', 'success');
  }

  const tabs = [
    { id: 'mentions' as const, label: 'Mentions', count: mentionUnread, icon: <Bell size={14} /> },
    { id: 'replies' as const, label: 'Replies', count: replyUnread, icon: <Reply size={14} /> },
    { id: 'requests' as const, label: 'Requests', count: requests?.length ?? 0, icon: <UserPlus size={14} /> },
    {
      id: 'unread' as const,
      label: 'Unread',
      count: unreadChannels.length + unread.length,
      icon: <CheckCheck size={14} />,
    },
  ];

  return (
    <Modal
      title="Inbox"
      subtitle="Mentions, friend requests and unread conversations in one place."
      onClose={closeModal}
      width="max-w-xl"
    >
      <div className="mb-4 flex gap-1 overflow-x-auto border-b border-ink-700">
        {tabs.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setTab(entry.id)}
            aria-pressed={tab === entry.id}
            className={`-mb-px flex min-h-[38px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-xs font-medium transition ${
              tab === entry.id
                ? 'border-tide-400 text-white'
                : 'border-transparent text-slate-400 hover:border-ink-600 hover:text-slate-200'
            }`}
          >
            {entry.icon}
            {entry.label}
            {entry.count > 0 ? (
              <span className="rounded-[4px] bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {entry.count > 99 ? '99+' : entry.count}
              </span>
            ) : null}
          </button>
        ))}
      </div>

      {tab === 'mentions' ? (
        <InboxMentions error={error} items={items} onOpen={openMention} />
      ) : tab === 'replies' ? (
        <InboxReplies
          replies={replies}
          onOpen={(item) => openChannelAt(item.guildId, item.channelId)}
        />
      ) : tab === 'requests' ? (
        <InboxRequests
          requests={requests}
          onAnswer={(request, accept) => void answer(request, accept)}
        />
      ) : (
        <InboxUnread
          unreadChannels={unreadChannels}
          unread={unread}
          selfId={selfId}
          onOpenChannel={openChannelAt}
          onOpenDm={(dmId) => {
            setActiveDm(dmId);
            closeModal();
          }}
          onMarkAllRead={markAllRead}
        />
      )}
    </Modal>
  );
}
