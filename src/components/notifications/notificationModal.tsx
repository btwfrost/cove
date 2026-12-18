import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { closeModal, store, toast } from '../../lib/store';
import { Modal } from '../ui';
import { Choice, type NoticeLevel } from './choice';

const MUTE_CHOICES = [
  { label: 'Mute 1 hour', short: '1 hour', minutes: 60 },
  { label: 'Mute 8 hours', short: '8 hours', minutes: 8 * 60 },
  { label: 'Mute 1 day', short: '1 day', minutes: 24 * 60 },
  { label: 'Mute 1 week', short: '1 week', minutes: 7 * 24 * 60 },
];

function normalize(value: string | undefined, fallback: NoticeLevel): NoticeLevel {
  if (value === 'all' || value === 'mentions' || value === 'none') return value;
  return fallback;
}

/**
 * A server or channel can stop phone notices. Cove only pushes a mention, so
 * "On" and "Mentions" send the same phone notice; the separate choice keeps
 * the setting ready for other alerts. "Off" means silence. A channel choice is
 * independent of the server choice, and a channel mute can end by itself.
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
  const [serverLevel, setServerLevel] = useState<NoticeLevel>('all');
  const [channelLevel, setChannelLevel] = useState<NoticeLevel>('all');
  const [channelExpiresAt, setChannelExpiresAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'server' | 'channel' | 'reset' | null>(null);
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
        const fallback = normalize(server?.level, 'all');
        setServerLevel(fallback);
        if (channelId) {
          const channel = levels.find(
            (row) => row.guildId === guildId && row.channelId === channelId,
          );
          channelExplicit.current = Boolean(channel);
          setChannelLevel(channel ? normalize(channel.level, fallback) : fallback);
          setChannelExpiresAt(channel?.expiresAt ?? null);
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

  async function save(
    level: NoticeLevel,
    where: 'server' | 'channel',
    durationMinutes?: number,
  ) {
    if (busy) return;
    setBusy(where);
    try {
      const result = await api.setNotificationPref({
        guildId,
        ...(where === 'channel' && channelId ? { channelId } : {}),
        level,
        ...(durationMinutes ? { durationMinutes } : {}),
      });
      // The open tab uses the same choice at once, for sounds and popups.
      store.set((state) => {
        const guilds = { ...state.notificationPrefs.guilds };
        const channels = { ...state.notificationPrefs.channels };
        const expires = { ...(state.notificationPrefs.expires ?? {}) };
        if (where === 'server') {
          guilds[guildId] = level;
          if (result.expiresAt) expires[guildId] = result.expiresAt;
          else delete expires[guildId];
        } else if (channelId) {
          channels[channelId] = level;
          if (result.expiresAt) expires[channelId] = result.expiresAt;
          else delete expires[channelId];
        }
        return { notificationPrefs: { guilds, channels, expires } };
      });
      if (where === 'server') {
        setServerLevel(level);
        // A channel with no row of its own follows the server at once.
        if (channelId && !channelExplicit.current) setChannelLevel(level);
      } else {
        channelExplicit.current = true;
        setChannelLevel(level);
        setChannelExpiresAt(result.expiresAt ?? null);
      }
      const duration = MUTE_CHOICES.find((choice) => choice.minutes === durationMinutes);
      toast(
        duration
          ? `${label} is muted for ${duration.short}.`
          : level === 'none'
            ? `Notices are off for ${where === 'server' ? 'this server' : label}.`
            : level === 'mentions'
              ? `Only mentions will notify for ${where === 'server' ? 'this server' : label}.`
              : `Notices are on for ${where === 'server' ? 'this server' : label}.`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That choice was not saved.', 'error');
    }
    setBusy(null);
  }

  async function resetChannel() {
    if (busy || !channelId) return;
    setBusy('reset');
    try {
      await api.resetNotificationPref({ guildId, channelId });
      store.set((state) => {
        const channels = { ...state.notificationPrefs.channels };
        const expires = { ...(state.notificationPrefs.expires ?? {}) };
        delete channels[channelId];
        delete expires[channelId];
        return { notificationPrefs: { ...state.notificationPrefs, channels, expires } };
      });
      channelExplicit.current = false;
      setChannelExpiresAt(null);
      setChannelLevel(serverLevel);
      toast(`${label} now follows the server choice.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That choice was not reset.', 'error');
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
          <>
            <Choice
              title={label}
              detail={
                channelExpiresAt
                  ? `This channel only. Its choice ends on ${new Date(channelExpiresAt).toLocaleString()}.`
                  : 'This channel only. It does not change the server.'
              }
              value={channelLevel}
              busy={loading || busy === 'channel' || busy === 'reset'}
              onChange={(level) => void save(level, 'channel')}
            />
            {channelExplicit.current ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                <span>
                  {channelExpiresAt
                    ? `Muted until ${new Date(channelExpiresAt).toLocaleString()}.`
                    : 'This channel has its own choice.'}
                </span>
                <button
                  type="button"
                  disabled={busy === 'reset' || busy === 'channel'}
                  onClick={() => void resetChannel()}
                  className="rounded-[4px] border border-ink-650 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white disabled:opacity-50"
                >
                  Use server default
                </button>
              </div>
            ) : null}
            <div>
              <p className="mb-1.5 text-xs font-medium text-slate-400">Mute {label} for</p>
              <div className="flex flex-wrap gap-1.5">
                {MUTE_CHOICES.map((choice) => (
                  <button
                    key={choice.minutes}
                    type="button"
                    disabled={loading || busy === 'channel' || busy === 'reset'}
                    onClick={() => void save('none', 'channel', choice.minutes)}
                    className="rounded-[4px] border border-ink-650 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-ink-500 hover:text-white disabled:opacity-50"
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : null}
        <p className="text-xs leading-relaxed text-slate-500">
          This controls phone notices, sounds and popups. Messages still count as unread in the
          channel.
        </p>
      </div>
    </Modal>
  );
}
