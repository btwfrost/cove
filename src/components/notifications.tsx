import { useEffect, useRef, useState } from 'react';
import { Bell, Check, Hash, Loader2 } from 'lucide-react';
import { api } from '../lib/api';
import { closeModal, setActiveChannel, store, toast, useApp } from '../lib/store';
import type { MentionItem } from '../lib/types';
import { Avatar, EmptyState, Modal } from './ui';
import { fullStamp } from '../lib/time';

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
    <div className="rounded-xl border border-ink-700 bg-ink-900/60 p-3">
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
            className={`flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition ${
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

/** The last forty messages that named the signed-in person. */
export function MentionsModal() {
  const [items, setItems] = useState<MentionItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const guilds = useApp((state) => state.guilds);

  useEffect(() => {
    let alive = true;
    api
      .mentions()
      .then(({ mentions }) => {
        if (!alive) return;
        setItems(mentions);
        // Opening the list is reading it. The unread dots go away, the rows stay.
        if (mentions.some((row) => !row.readAt)) void api.markMentionsRead().catch(() => undefined);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not load mentions.');
      });
    return () => {
      alive = false;
    };
  }, []);

  function open(item: MentionItem) {
    const guild = guilds.find((entry) => entry.id === item.guildId);
    if (!guild) {
      toast('You are no longer in that server.', 'error');
      return;
    }
    setActiveChannel(item.guildId, item.channelId);
    void import('../lib/chat').then((mod) => mod.loadMessages(item.channelId));
    closeModal();
  }

  return (
    <Modal
      title="Mentions"
      subtitle="Messages that named you, newest first."
      onClose={closeModal}
      width="max-w-xl"
    >
      {error ? (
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
        <ul className="max-h-[62vh] space-y-1.5 overflow-y-auto pr-1">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => open(item)}
                className={`flex w-full gap-2.5 rounded-xl border px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50 ${
                  item.readAt ? 'border-ink-700 bg-ink-900/40' : 'border-tide-500/30 bg-tide-500/5'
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
      )}
    </Modal>
  );
}
