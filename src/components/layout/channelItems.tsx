import { useEffect, useRef, useState } from 'react';
import {
  Bell,
  CheckCheck,
  Hand,
  Hash,
  Link2,
  MessagesSquare,
  MicOff,
  Pencil,
  Radio,
  Settings,
  ShieldCheck,
  Trash2,
  Volume2,
} from 'lucide-react';
import {
  channelById,
  guildById,
  openModal,
  setActiveChannel,
  store,
  toast,
  unreadCount,
  useApp,
} from '../../lib/store';
import { api } from '../../lib/api';
import { joinVoice } from '../../lib/socket';
import { loadMessages, markRead, prefetchChannel } from '../../lib/chat';
import { useContextMenu, longPress, type MenuEntry } from '../contextMenu';
import { Avatar } from '../ui';
import {
  SLOW_CHOICES,
  channelLink,
  copyText,
  deleteChannelWith,
  setSlowMode,
} from './actions';
import { canManageChannels, categoryChoices } from './channelState';

/** A short dialog for a channel name, so Rename does not open the whole panel. */
export function RenameChannel({
  guildId,
  channelId,
  current,
  onClose,
}: {
  guildId: string;
  channelId: string;
  current: string;
  onClose: () => void;
}) {
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const next = name.trim();
    if (!next || busy) return;
    setBusy(true);
    try {
      const { channel } = await api.updateChannel(channelId, { name: next });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guildId
            ? {
                ...entry,
                channels: entry.channels.map((item) =>
                  item.id === channel.id ? channel : item,
                ),
              }
            : entry,
        ),
      }));
      toast('Channel renamed.', 'success');
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not rename the channel.', 'error');
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-ink-950/70 p-4"
      onClick={onClose}
    >
      <form
        onSubmit={save}
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-sm rounded-md border border-ink-900 bg-ink-800 p-4 shadow-panel"
      >
        <p className="text-sm font-semibold text-slate-100">Rename channel</p>
        <p className="mt-0.5 text-xs text-slate-500">Between 1 and 24 characters.</p>
        <input
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={24}
          className="mt-3 w-full rounded-[3px] border border-ink-900 bg-ink-900 px-3 py-2 text-sm text-[#dbdee1] outline-none transition focus:ring-1 focus:ring-tide-400"
        />
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-[3px] px-3 py-1.5 text-xs font-medium text-[#b5bac1] transition hover:underline"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="rounded-[3px] bg-tide-400 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-tide-500 disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Rename'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function TextChannelItem({ guildId, channelId }: { guildId: string; channelId: string }) {
  const active = useApp((state) => state.activeChannelId === channelId);
  const unread = useApp((state) => (active ? 0 : unreadCount(state, channelId)));
  const channel = useApp((state) => channelById(state, channelId)?.channel ?? null);
  const guild = useApp((state) => guildById(state, guildId));
  const me = useApp((state) => state.user);
  const menu = useContextMenu();
  const [renaming, setRenaming] = useState(false);
  const prefetchTimer = useRef<number | null>(null);

  // A short hover starts the read before the click. A sweep across the list
  // does not start a request for every channel it crosses.
  useEffect(
    () => () => {
      if (prefetchTimer.current) window.clearTimeout(prefetchTimer.current);
    },
    [],
  );
  function startPrefetch() {
    if (active || prefetchTimer.current) return;
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = null;
      prefetchChannel(channelId);
    }, 60);
  }
  function stopPrefetch() {
    if (!prefetchTimer.current) return;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = null;
  }
  function openChannel() {
    if (!active) {
      setActiveChannel(guildId, channelId);
      return;
    }
    // A click on the open channel is also a retry. It must not be a no-op
    // when the first read is still slow or has failed.
    const state = store.get();
    if (!state.messages[channelId]?.length || state.messagesError[channelId]) {
      void loadMessages(channelId);
    }
  }
  if (!channel || !guild) return null;

  const canManage = canManageChannels(guild, me?.id);

  const entries: MenuEntry[] = [
    {
      kind: 'item',
      label: 'Open channel',
      icon: <Hash size={14} />,
      run: () => setActiveChannel(guildId, channelId),
    },
    {
      kind: 'item',
      label: 'Mark as read',
      icon: <CheckCheck size={14} />,
      run: () => {
        markRead(channelId);
        toast('Marked as read.', 'info');
      },
    },
    {
      kind: 'item',
      label: 'Copy link',
      icon: <Link2 size={14} />,
      run: () => void copyText(channelLink(guildId, channelId), 'Channel link copied.'),
    },
    {
      kind: 'item',
      label: 'Notifications',
      icon: <Bell size={14} />,
      run: () =>
        openModal({
          kind: 'notifications',
          guildId,
          channelId,
          label: `#${channel.name}`,
        }),
    },
  ];

  if (canManage) {
    entries.push(
      { kind: 'separator' },
      { kind: 'item', label: 'Rename', icon: <Pencil size={14} />, run: () => setRenaming(true) },
      {
        kind: 'submenu',
        label: 'Slow mode',
        entries: SLOW_CHOICES.map((seconds) => ({
          kind: 'item' as const,
          label: seconds === 0 ? 'Off' : `One message per ${seconds} s`,
          run: () => void setSlowMode(channelId, seconds),
        })),
      },
      {
        kind: 'submenu',
        label: 'Move to category',
        entries: categoryChoices(guildId, channelId, channel.categoryId ?? null, guild.categories),
      },
      {
        kind: 'item',
        label: 'Permissions',
        icon: <ShieldCheck size={14} />,
        run: () => openModal({ kind: 'channel-permissions', channelId }),
      },
      {
        kind: 'item',
        label: 'Edit channel',
        icon: <Settings size={14} />,
        run: () => openModal({ kind: 'channel-settings', channelId }),
      },
      {
        kind: 'item',
        label: 'Delete channel',
        icon: <Trash2 size={14} />,
        danger: true,
        run: () => void deleteChannelWith(guildId, channelId, channel.name),
      },
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={openChannel}
        onPointerEnter={startPrefetch}
        onPointerLeave={stopPrefetch}
        onFocus={startPrefetch}
        onBlur={stopPrefetch}
        onContextMenu={(event) => menu.openEvent(event, entries)}
        {...longPress((x, y) => menu.openAt(x, y, entries))}
        className={`group relative flex min-h-[34px] w-full items-center gap-1.5 rounded-[4px] px-2 py-[6px] text-left text-[15px] transition md:min-h-0 ${
          active
            ? 'bg-ink-700 text-white'
            : unread
              ? 'font-medium text-white hover:bg-ink-750/60'
              : 'font-medium text-[#949ba4] hover:bg-ink-750/60 hover:text-[#dbdee1]'
        }`}
      >
        {unread && !active ? (
          <span aria-hidden="true" className="absolute -left-1 h-2 w-1 rounded-r-full bg-white" />
        ) : null}
        <Hash
          size={20}
          className={`shrink-0 ${active || unread ? 'text-[#dbdee1]' : 'text-[#80848e]'}`}
        />
        <span className={`min-w-0 flex-1 truncate ${unread ? 'font-semibold' : ''}`}>
          {channel.name}
        </span>
        {unread ? (
          <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 py-0.5 text-center text-[11px] font-bold leading-4 text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </button>
      {menu.element}
      {renaming ? (
        <RenameChannel
          guildId={guildId}
          channelId={channelId}
          current={channel.name}
          onClose={() => setRenaming(false)}
        />
      ) : null}
    </>
  );
}

export function ForumChannelItem({ guildId, channelId }: { guildId: string; channelId: string }) {
  const active = useApp((state) => state.activeChannelId === channelId);
  const unread = useApp((state) => (active ? 0 : unreadCount(state, channelId)));
  const channel = useApp((state) => channelById(state, channelId)?.channel ?? null);
  const guild = useApp((state) => guildById(state, guildId));
  const me = useApp((state) => state.user);
  const menu = useContextMenu();
  const [renaming, setRenaming] = useState(false);
  if (!channel || !guild) return null;

  const canManage = canManageChannels(guild, me?.id);
  const entries: MenuEntry[] = [
    {
      kind: 'item',
      label: 'Open forum',
      icon: <MessagesSquare size={14} />,
      run: () => setActiveChannel(guildId, channelId),
    },
    {
      kind: 'item',
      label: 'Copy link',
      icon: <Link2 size={14} />,
      run: () => void copyText(channelLink(guildId, channelId), 'Forum link copied.'),
    },
    {
      kind: 'item',
      label: 'Notifications',
      icon: <Bell size={14} />,
      run: () =>
        openModal({
          kind: 'notifications',
          guildId,
          channelId,
          label: `#${channel.name}`,
        }),
    },
  ];

  if (canManage) {
    entries.push(
      { kind: 'separator' },
      { kind: 'item', label: 'Rename', icon: <Pencil size={14} />, run: () => setRenaming(true) },
      {
        kind: 'submenu',
        label: 'Move to category',
        entries: categoryChoices(guildId, channelId, channel.categoryId ?? null, guild.categories),
      },
      {
        kind: 'item',
        label: 'Permissions',
        icon: <ShieldCheck size={14} />,
        run: () => openModal({ kind: 'channel-permissions', channelId }),
      },
      {
        kind: 'item',
        label: 'Edit channel',
        icon: <Settings size={14} />,
        run: () => openModal({ kind: 'channel-settings', channelId }),
      },
      {
        kind: 'item',
        label: 'Delete channel',
        icon: <Trash2 size={14} />,
        danger: true,
        run: () => void deleteChannelWith(guildId, channelId, channel.name),
      },
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setActiveChannel(guildId, channelId)}
        onContextMenu={(event) => menu.openEvent(event, entries)}
        {...longPress((x, y) => menu.openAt(x, y, entries))}
        className={`group relative flex min-h-[34px] w-full items-center gap-1.5 rounded-[4px] px-2 py-[6px] text-left text-[15px] transition md:min-h-0 ${
          active
            ? 'bg-ink-700 text-white'
            : unread
              ? 'font-medium text-white hover:bg-ink-750/60'
              : 'font-medium text-[#949ba4] hover:bg-ink-750/60 hover:text-[#dbdee1]'
        }`}
      >
        {unread && !active ? (
          <span aria-hidden="true" className="absolute -left-1 h-2 w-1 rounded-r-full bg-white" />
        ) : null}
        <MessagesSquare
          size={19}
          className={`shrink-0 ${active || unread ? 'text-[#dbdee1]' : 'text-[#80848e]'}`}
        />
        <span className={`min-w-0 flex-1 truncate ${unread ? 'font-semibold' : ''}`}>
          {channel.name}
        </span>
        {unread ? (
          <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 py-0.5 text-center text-[11px] font-bold leading-4 text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </button>
      {menu.element}
      {renaming ? (
        <RenameChannel
          guildId={guildId}
          channelId={channelId}
          current={channel.name}
          onClose={() => setRenaming(false)}
        />
      ) : null}
    </>
  );
}

const EMPTY: never[] = [];

export function VoiceChannelItem({ guildId, channelId }: { guildId: string; channelId: string }) {
  const channel = useApp((state) => channelById(state, channelId)?.channel ?? null);
  const occupants = useApp((state) => state.voiceRooms[channelId] ?? EMPTY);
  const guild = useApp((state) => guildById(state, guildId));
  const connected = useApp((state) => state.voice.channelId === channelId);
  const speaking = useApp((state) => state.voice.speaking);
  const [busy, setBusy] = useState(false);
  const me = useApp((state) => state.user);
  const menu = useContextMenu();

  if (!channel || !guild) return null;

  async function handleJoin() {
    if (busy) return;
    if (connected) {
      setActiveChannel(guildId, channelId);
      return;
    }
    setBusy(true);
    setActiveChannel(guildId, channelId);
    await joinVoice(channelId);
    setBusy(false);
  }

  const canManage = canManageChannels(guild, me?.id);

  const isStage = channel.type === 'stage';
  const StageIcon = isStage ? Radio : Volume2;
  const entries: MenuEntry[] = [
    {
      kind: 'item',
      label: isStage
        ? connected
          ? 'Open stage'
          : 'Join stage'
        : connected
          ? 'Open room'
          : 'Join room',
      icon: <StageIcon size={14} />,
      run: () => void handleJoin(),
    },
    {
      kind: 'item',
      label: 'Copy link',
      icon: <Link2 size={14} />,
      run: () => void copyText(channelLink(guildId, channelId), 'Room link copied.'),
    },
  ];

  if (canManage) {
    entries.push(
      { kind: 'separator' },
      {
        kind: 'submenu',
        label: 'Move to category',
        entries: categoryChoices(guildId, channelId, channel.categoryId ?? null, guild.categories),
      },
      {
        kind: 'item',
        label: 'Permissions',
        icon: <ShieldCheck size={14} />,
        run: () => openModal({ kind: 'channel-permissions', channelId }),
      },
      {
        kind: 'item',
        label: 'Edit channel',
        icon: <Settings size={14} />,
        run: () => openModal({ kind: 'channel-settings', channelId }),
      },
      {
        kind: 'item',
        label: 'Delete channel',
        icon: <Trash2 size={14} />,
        danger: true,
        run: () => void deleteChannelWith(guildId, channelId, channel.name),
      },
    );
  }

  return (
    <div>
      <button
        type="button"
        onClick={handleJoin}
        onContextMenu={(event) => menu.openEvent(event, entries)}
        {...longPress((x, y) => menu.openAt(x, y, entries))}
        className={`group flex min-h-[34px] w-full items-center gap-1.5 rounded-[4px] px-2 py-[6px] text-left text-[15px] transition md:min-h-0 ${
          connected
            ? 'bg-ink-750/40 text-white'
            : 'font-medium text-[#949ba4] hover:bg-ink-750/60 hover:text-[#dbdee1]'
        }`}
      >
        <StageIcon
          size={20}
          className={`shrink-0 ${connected ? 'text-[#dbdee1]' : 'text-[#80848e]'}`}
        />
        <span className="min-w-0 flex-1 truncate">{channel.name}</span>
        {occupants.length > 0 ? (
          <span className="pr-1 text-[11px] font-medium text-ink-500">{occupants.length}</span>
        ) : null}
      </button>

      {occupants.length > 0 ? (
        <div className="mb-1 ml-1 mt-0.5 space-y-[2px] pl-5 pr-1">
          {occupants.map((occupant) => {
            const member = guild?.members.find((m) => m.id === occupant.userId);
            const talking = Boolean(speaking[occupant.userId]);
            return (
              <div
                key={occupant.userId}
                className="flex h-8 items-center gap-2 rounded-[4px] px-2 transition hover:bg-ink-750/50"
              >
                <Avatar
                  name={member?.displayName ?? 'Member'}
                  color={member?.avatarColor ?? '#5865f2'}
                  size={24}
                  speaking={talking}
                  src={member?.avatarUrl}
                />
                <span
                  className={`min-w-0 flex-1 truncate text-[14px] font-medium ${
                    talking ? 'text-white' : 'text-[#949ba4]'
                  }`}
                >
                  {member?.displayName ?? 'Someone'}
                </span>
                {occupant.handRaised ? (
                  <Hand size={12} className="shrink-0 text-amber-300" aria-label="Hand raised" />
                ) : null}
                {occupant.deafened ? (
                  <MicOff size={13} className="shrink-0 text-[#f23f43]" />
                ) : occupant.muted ? (
                  <MicOff size={13} className="shrink-0 text-ink-400" />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {menu.element}
    </div>
  );
}
