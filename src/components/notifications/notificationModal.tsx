import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { closeModal, store, toast } from '../../lib/store';
import { Modal } from '../ui';
import { Choice } from './choice';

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
