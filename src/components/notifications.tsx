import { useEffect, useRef, useState } from 'react';
import { Bell, Check, CheckCheck, Hash, Loader2, Reply, UserPlus, X } from 'lucide-react';
import { api } from '../lib/api';
import {
  closeModal,
  refreshDms,
  refreshFriends,
  setActiveChannel,
  setActiveDm,
  store,
  toast,
  unreadChannelRows,
  useApp,
} from '../lib/store';
import { markDmRead, markRead } from '../lib/chat';
import type { FriendLink, MentionItem, ReplyItem } from '../lib/types';
import { Avatar, EmptyState, Modal } from './ui';
import { fullStamp } from '../lib/time';
import { dmAvatarMember, dmTitle } from './dm/shared';

/**
 * A server or channel can stop phone notices. Cove only pushes a mention, so
 * "on" means a notice when someone says @yourname and "off" means silence.
 * A channel choice is independent of the server choice.
 */
export function NotificationModal({
  guildId,
  channelId,
  label,
}: {
  guildId: string;
  channelId?: string;
  label: string;
}) {
  const [serverLevel, setServerLevel] = useState<'all' | 'none'>('all');
  const [channelLevel, setChannelLevel] = useState<'all' | 'none'>('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'server' | 'channel' | null>(null);
  // True only when this channel has its own saved row. Without one it follows
  // the server, so the two rows never disagree about what will happen.
  const channelExplicit = useRef(false);

  useEffect(() => {
    let alive = true;
    api
      .notificationPrefs()
      .then(({ levels }) => {
        if (!alive) return;
        const server = levels.find((row) => row.guildId === guildId && !row.channelId);
        const fallback = server?.level === 'none' ? 'none' : 'all';
        setServerLevel(fallback);
        if (channelId) {
          const channel = levels.find(
            (row) => row.guildId === guildId && row.channelId === channelId,
          );
          channelExplicit.current = Boolean(channel);
          setChannelLevel(channel ? (channel.level === 'none' ? 'none' : 'all') : fallback);
        }
      })
      .catch(() => toast('Could not read the notice settings.', 'error'))
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [guildId, channelId]);

  async function save(level: 'all' | 'none', where: 'server' | 'channel') {
    if (busy) return;
    setBusy(where);
    try {
      await api.setNotificationPref({
        guildId,
        ...(where === 'channel' && channelId ? { channelId } : {}),
        level,
      });
      // The open tab uses the same choice at once, for sounds and popups.
      store.set((state) => {
        const guilds = { ...state.notificationPrefs.guilds };
        const channels = { ...state.notificationPrefs.channels };
        if (where === 'server') guilds[guildId] = level;
        else if (channelId) channels[channelId] = level;
        return { notificationPrefs: { guilds, channels } };
      });
      if (where === 'server') {
        setServerLevel(level);
        // A channel with no row of its own follows the server at once.
        if (channelId && !channelExplicit.current) setChannelLevel(level);
      } else {
        channelExplicit.current = true;
        setChannelLevel(level);
      }
      toast(
        level === 'none'
          ? `Notices are off for ${where === 'server' ? 'this server' : label}.`
          : `Notices are on for ${where === 'server' ? 'this server' : label}.`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That choice was not saved.', 'error');
    }
    setBusy(null);
  }

  return (
    <Modal
      title="Notifications"
      subtitle="Phone notices, sounds and popups follow this choice. A phone notice arrives when someone says @yourname and you have no tab open."
      onClose={closeModal}
    >
      <div className="space-y-4">
        <Choice
          title="This server"
          detail="The default for every channel in it."
          value={serverLevel}
          busy={loading || busy === 'server'}
          onChange={(level) => void save(level, 'server')}
        />
        {channelId ? (
          <Choice
            title={label}
            detail="This channel only. It does not change the server."
            value={channelLevel}
            busy={loading || busy === 'channel'}
            onChange={(level) => void save(level, 'channel')}
          />
        ) : null}
        <p className="text-xs leading-relaxed text-slate-500">
          This controls phone notices, sounds and popups. Messages still count as unread in the channel.
        </p>
      </div>
    </Modal>
  );
}

function Choice({
  title,
  detail,
  value,
  busy,
  onChange,
}: {
  title: string;
  detail: string;
  value: 'all' | 'none';
  busy: boolean;
  onChange: (level: 'all' | 'none') => void;
}) {
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/40 p-3">
      <div className="flex items-center gap-2">
        <Bell size={14} className="text-slate-400" />
        <p className="text-sm font-medium text-slate-200">{title}</p>
        {busy ? <Loader2 size={13} className="animate-spin text-slate-500" /> : null}
      </div>
      <p className="mt-1 text-xs text-slate-500">{detail}</p>
      <div className="mt-2.5 flex gap-2">
        {(['all', 'none'] as const).map((level) => (
          <button
            key={level}
            type="button"
            disabled={busy}
            aria-pressed={value === level}
            onClick={() => onChange(level)}
            className={`flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-[4px] border px-3 text-xs font-medium transition ${
              value === level
                ? 'border-tide-500/50 bg-tide-500/10 text-tide-200'
                : 'border-ink-650 text-slate-400 hover:border-ink-500 hover:text-slate-200'
            }`}
          >
            {value === level ? <Check size={13} /> : null}
            {level === 'all' ? 'On' : 'Off'}
          </button>
        ))}
      </div>
    </div>
  );
}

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
    void import('../lib/chat').then((mod) => mod.loadMessages(channelId));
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
        error ? (
          <p className="py-6 text-center text-sm text-rose-300">{error}</p>
        ) : items === null ? (
          <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
            <Loader2 size={15} className="animate-spin" /> Loading mentions…
          </p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Bell size={22} />}
            title="No mentions yet"
            body="When someone types @yourname in a channel you can read, it appears here."
          />
        ) : (
          <ul className="max-h-[58vh] space-y-1 overflow-y-auto pr-1">
            {items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => openMention(item)}
                  className={`flex w-full gap-2.5 rounded-[4px] border px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50 ${
                    item.readAt ? 'border-ink-700/70 bg-ink-850/60' : 'border-tide-500/30 bg-tide-500/5'
                  }`}
                >
                  <Avatar
                    name={item.author.displayName}
                    color={item.author.avatarColor}
                    src={item.author.avatarUrl}
                    size={34}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-1.5">
                      <span className="truncate text-sm font-semibold text-white">
                        {item.author.displayName}
                      </span>
                      <span className="flex items-center gap-0.5 text-[11px] text-slate-500">
                        <Hash size={10} /> {item.channelName}
                      </span>
                      <span className="text-[11px] text-slate-600">
                        {item.guildName} · {fullStamp(item.createdAt)}
                      </span>
                    </span>
                    <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-slate-300">
                      {item.content || 'Sent a file.'}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : tab === 'replies' ? (
        replies === null ? (
          <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
            <Loader2 size={15} className="animate-spin" /> Loading replies…
          </p>
        ) : replies.length === 0 ? (
          <EmptyState
            icon={<Reply size={22} />}
            title="No replies yet"
            body="When someone replies to one of your messages, it waits here."
          />
        ) : (
          <ul className="max-h-[58vh] space-y-1 overflow-y-auto pr-1">
            {replies.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => openChannelAt(item.guildId, item.channelId)}
                  className={`flex w-full gap-2.5 rounded-[4px] border px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50 ${
                    item.readAt ? 'border-ink-700/70 bg-ink-850/60' : 'border-tide-500/30 bg-tide-500/5'
                  }`}
                >
                  <Avatar
                    name={item.author.displayName}
                    color={item.author.avatarColor}
                    src={item.author.avatarUrl}
                    size={34}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-1.5">
                      <span className="truncate text-sm font-semibold text-white">
                        {item.author.displayName}
                      </span>
                      <span className="flex items-center gap-0.5 text-[11px] text-slate-500">
                        <Hash size={10} /> {item.channelName}
                      </span>
                      <span className="text-[11px] text-slate-600">
                        {item.guildName} · {fullStamp(item.createdAt)}
                      </span>
                    </span>
                    <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-slate-300">
                      {item.content || 'Sent a file.'}
                    </span>
                    <span className="mt-0.5 line-clamp-1 block text-[11px] text-slate-500">
                      Replying to: {item.parentContent || 'a message'}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : tab === 'requests' ? (
        requests === null ? (
          <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
            <Loader2 size={15} className="animate-spin" /> Loading requests…
          </p>
        ) : requests.length === 0 ? (
          <EmptyState
            icon={<UserPlus size={22} />}
            title="No friend requests"
            body="When someone asks to be friends, the request waits here."
          />
        ) : (
          <ul className="max-h-[58vh] space-y-1 overflow-y-auto pr-1">
            {requests.map((request) => (
              <li
                key={request.user.id}
                className="flex items-center gap-2.5 rounded-[4px] border border-ink-700 bg-ink-850/60 px-3 py-2.5"
              >
                <Avatar
                  name={request.user.displayName}
                  color={request.user.avatarColor}
                  src={request.user.avatarUrl}
                  size={34}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-white">
                    {request.user.displayName}
                  </p>
                  <p className="truncate text-[11px] text-slate-500">
                    @{request.user.username} · {fullStamp(request.at)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void answer(request, true)}
                  title={`Accept ${request.user.displayName}`}
                  className="rounded-[4px] bg-tide-400 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-tide-500"
                >
                  Accept
                </button>
                <button
                  type="button"
                  onClick={() => void answer(request, false)}
                  title="Decline"
                  aria-label="Decline"
                  className="rounded-[4px] border border-ink-600 p-1.5 text-slate-400 transition hover:text-slate-200"
                >
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
        )
      ) : unreadChannels.length === 0 && unread.length === 0 ? (
        <EmptyState
          icon={<CheckCheck size={22} />}
          title="No unread messages"
          body="Channels and direct messages with something new wait here until you read them."
        />
      ) : (
        <div className="max-h-[58vh] overflow-y-auto pr-1">
          <div className="mb-2 flex items-center justify-between gap-2 px-1">
            <p className="text-[11px] text-slate-500">
              {unreadChannels.length + unread.length} with something new
            </p>
            <button
              type="button"
              onClick={markAllRead}
              className="rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-tide-500/50 hover:text-white"
            >
              Mark all read
            </button>
          </div>

          {unreadChannels.length > 0 ? (
            <>
              <p className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-600">
                Channels
              </p>
              <ul className="space-y-1.5">
                {unreadChannels.map((row) => (
                  <li key={row.channelId}>
                    <button
                      type="button"
                      onClick={() => openChannelAt(row.guildId, row.channelId)}
                      className="flex w-full items-center gap-2.5 rounded-[4px] border border-tide-500/30 bg-tide-500/5 px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50"
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-ink-800 text-slate-400">
                        <Hash size={15} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-white">
                          #{row.channelName}
                        </span>
                        <span className="block truncate text-[11px] text-slate-500">
                          {row.guildName}
                        </span>
                      </span>
                      <span className="rounded-[4px] bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-white">
                        {row.count > 99 ? '99+' : row.count}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          {unread.length > 0 ? (
            <>
              <p className="mb-1 mt-3 px-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-600">
                Direct messages
              </p>
              <ul className="space-y-1.5">
                {unread.map((entry) => (
                  <li key={entry.dm.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveDm(entry.dm.id);
                        closeModal();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-[4px] border border-tide-500/30 bg-tide-500/5 px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50"
                    >
                      <Avatar
                        name={dmTitle(entry.dm, selfId)}
                        color={dmAvatarMember(entry.dm, selfId)?.avatarColor ?? '#5865f2'}
                        src={entry.dm.isGroup ? null : dmAvatarMember(entry.dm, selfId)?.avatarUrl}
                        size={34}
                      />
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-white">
                        {dmTitle(entry.dm, selfId)}
                      </span>
                      <span className="rounded-[4px] bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-white">
                        {entry.unread > 99 ? '99+' : entry.unread}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
