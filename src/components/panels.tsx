import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Compass,
  Crown,
  Headphones,
  Hash,
  LogOut,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Plus,
  Search,
  Settings,
  Shield,
  Volume2,
  VolumeX,
  ChevronDown,
  MessageSquare,
  PanelRight,
  AtSign,
  CheckCheck,
  Copy,
  Flag,
  Link2,
  Pencil,
  Trash2,
} from 'lucide-react';
import {
  channelById,
  dmUnread,
  guildById,
  incomingRequests,
  openDms,
  openGuild,
  openModal,
  presenceOf,
  setActiveChannel,
  setActiveDm,
  store,
  unreadCount,
  useApp,
} from '../lib/store';
import { api } from '../lib/api';
import { joinVoice, leaveVoice } from '../lib/socket';
import {
  isScreenSharing,
  screenShares,
  screensVersion,
  setDeafened,
  setMuted,
  startScreenShare,
  stopScreenShare,
  subscribeScreens,
} from '../lib/voice';
import { memberRoleColor } from '../lib/roles';
import { markRead } from '../lib/chat';
import { longPress, useContextMenu, type MenuEntry } from './contextMenu';
import { toast } from '../lib/store';
import type { Guild, GuildMember, PresenceStatus } from '../lib/types';
import { Avatar, Banner, Button, Logo, STATUS_LABEL, StatusDot } from './ui';

/* ------------------------------------------------------------ menu helpers */

async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done, 'success');
  } catch {
    toast('The browser would not copy. Select the text by hand.', 'error');
  }
}

function channelLink(guildId: string, channelId: string) {
  return `${window.location.origin}/g/${guildId}/${channelId}`;
}

async function openDmWith(userId: string) {
  try {
    const { dm } = await api.openDm(userId);
    store.set((state) => ({
      dms: state.dms.some((entry) => entry.dm.id === dm.id)
        ? state.dms
        : [{ dm, unread: 0 }, ...state.dms],
    }));
    setActiveDm(dm.id);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not open that conversation.', 'error');
  }
}

async function deleteChannelWith(guildId: string, channelId: string, name: string) {
  if (!window.confirm(`Delete #${name}? Its messages go too.`)) return;
  try {
    await api.deleteChannel(channelId);
    const state = store.get();
    const guild = state.guilds.find((entry) => entry.id === guildId);
    const rest = guild ? guild.channels.filter((entry) => entry.id !== channelId) : [];
    const nextText = rest.find((entry) => entry.type === 'text');
    store.set((snapshot) => ({
      guilds: snapshot.guilds.map((entry) =>
        entry.id === guildId ? { ...entry, channels: rest } : entry,
      ),
      activeChannelId:
        snapshot.activeChannelId === channelId ? (nextText?.id ?? null) : snapshot.activeChannelId,
    }));
    toast('Channel deleted.', 'info');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not delete the channel.', 'error');
  }
}

async function setSlowMode(channelId: string, seconds: number) {
  try {
    const res = await fetch(`/api/channels/${channelId}/slowmode`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seconds }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(data?.error ?? 'Slow mode was not saved.');
    }
    toast(seconds === 0 ? 'Slow mode is off.' : `Slow mode: one message per ${seconds} s.`, 'info');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Slow mode was not saved.', 'error');
  }
}

const SLOW_CHOICES = [0, 5, 10, 30, 60];

/** A short dialog for a channel name, so Rename does not open the whole panel. */
function RenameChannel({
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
                channels: entry.channels.map((item) => (item.id === channel.id ? channel : item)),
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
        className="w-full max-w-sm rounded-2xl border border-ink-700 bg-ink-850 p-4 shadow-panel"
      >
        <p className="text-sm font-semibold text-slate-100">Rename channel</p>
        <p className="mt-0.5 text-xs text-slate-500">Between 1 and 24 characters.</p>
        <input
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={24}
          className="mt-3 w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-tide-500/60"
        />
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-ink-700 px-3 py-1.5 text-xs text-slate-400 transition hover:text-slate-200"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="rounded-lg bg-tide-400 px-3 py-1.5 text-xs font-semibold text-ink-900 transition hover:bg-tide-300 disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Rename'}
          </button>
        </div>
      </form>
    </div>
  );
}

/* ------------------------------------------------------------------ rail */

export function GuildRail() {
  const guilds = useApp((state) => state.guilds);
  const activeGuildId = useApp((state) => state.activeGuildId);
  const voiceChannelId = useApp((state) => state.voice.channelId);
  const view = useApp((state) => state.view);
  const dmBadge = useApp((state) => dmUnread(state) + incomingRequests(state));

  return (
    <nav className="flex h-full w-[68px] shrink-0 flex-col items-center gap-2 border-r border-ink-800 bg-ink-900 py-3">
      <button
        type="button"
        onClick={() => {
          const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true });
          window.dispatchEvent(event);
        }}
        className="group relative flex h-11 w-11 items-center justify-center rounded-2xl bg-ink-800 transition hover:rounded-xl hover:bg-ink-700"
        title="Quick switch (Ctrl K)"
      >
        <Logo size={30} />
      </button>

      <button
        type="button"
        onClick={openDms}
        className={`relative flex h-11 w-11 items-center justify-center rounded-2xl transition ${
          view === 'dms' || view === 'friends'
            ? 'rounded-xl bg-tide-500/15 text-tide-300'
            : 'bg-ink-800 text-slate-300 hover:rounded-xl hover:bg-ink-700 hover:text-white'
        }`}
        title="Direct messages"
      >
        <MessageSquare size={19} />
        {dmBadge > 0 ? (
          <span className="absolute -right-0.5 -top-0.5 min-w-[16px] rounded-full bg-tide-400 px-1 text-center text-[9px] font-bold leading-4 text-ink-900">
            {dmBadge > 9 ? '9+' : dmBadge}
          </span>
        ) : null}
      </button>

      <div className="my-1 h-px w-8 bg-ink-700" />

      <div className="flex w-full flex-1 flex-col items-center gap-2 overflow-y-auto pb-2">
        {guilds.map((guild) => (
          <GuildIcon
            key={guild.id}
            guild={guild}
            active={view === 'guild' && guild.id === activeGuildId}
            hasVoice={Boolean(
              voiceChannelId && guild.channels.some((c) => c.id === voiceChannelId),
            )}
            onClick={() => openGuild(guild.id)}
          />
        ))}

        <button
          type="button"
          onClick={() => openModal({ kind: 'create-guild' })}
          className="flex h-11 w-11 items-center justify-center rounded-2xl border border-dashed border-ink-600 text-tide-400 transition hover:rounded-xl hover:border-tide-500 hover:bg-tide-500/10"
          title="Create a server"
        >
          <Plus size={20} />
        </button>

        <button
          type="button"
          onClick={() => openModal({ kind: 'join-invite' })}
          className="flex h-11 w-11 items-center justify-center rounded-2xl border border-ink-700 text-slate-400 transition hover:rounded-xl hover:bg-ink-800 hover:text-white"
          title="Join with an invite"
        >
          <Compass size={19} />
        </button>
      </div>
    </nav>
  );
}

function GuildIcon({
  guild,
  active,
  hasVoice,
  onClick,
}: {
  guild: Guild;
  active: boolean;
  hasVoice: boolean;
  onClick: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const picture = guild.iconUrl && !failed ? guild.iconUrl : null;

  return (
    <button
      type="button"
      onClick={onClick}
      title={guild.name}
      className="group relative flex w-full items-center justify-center"
    >
      <span
        className={`absolute left-0 w-1 rounded-r-full bg-white transition-all ${
          active ? 'h-8' : 'h-0 group-hover:h-4'
        }`}
      />
      <span
        className={`flex h-11 w-11 items-center justify-center overflow-hidden text-sm font-bold text-ink-900 transition-all ${
          active ? 'rounded-xl' : 'rounded-2xl group-hover:rounded-xl'
        }`}
        style={{ background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)` }}
      >
        {picture ? (
          <img
            src={picture}
            alt=""
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover"
            onError={() => setFailed(true)}
          />
        ) : (
          guild.name.slice(0, 2).toUpperCase()
        )}
      </span>
      {hasVoice ? (
        <span className="absolute bottom-0.5 right-2 h-2 w-2 rounded-full bg-tide-400 ring-2 ring-ink-900" />
      ) : null}
    </button>
  );
}

function GuildBadge({ guild }: { guild: Guild }) {
  const [failed, setFailed] = useState(false);
  const picture = guild.iconUrl && !failed ? guild.iconUrl : null;
  return (
    <span
      className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-lg text-[10px] font-bold text-ink-900"
      style={{ background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)` }}
    >
      {picture ? (
        <img
          src={picture}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        guild.name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

/* -------------------------------------------------------------- sidebar */

export function ChannelSidebar() {
  const guildId = useApp((state) => state.activeGuildId);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const [menuOpen, setMenuOpen] = useState(false);

  if (!guild || !guildId) {
    return (
      <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-ink-800 bg-ink-850">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <Logo size={38} />
          <p className="text-sm text-slate-400">Pick a server to start, or make your own.</p>
          <button
            type="button"
            onClick={() => openModal({ kind: 'create-guild' })}
            className="rounded-xl bg-tide-400 px-4 py-2 text-sm font-semibold text-ink-900 hover:bg-tide-300"
          >
            Create a server
          </button>
        </div>
        <UserPanel />
      </aside>
    );
  }

  const canManage = guild.role === 'owner' || guild.role === 'admin';
  const textChannels = guild.channels.filter((channel) => channel.type === 'text');
  const voiceChannels = guild.channels.filter((channel) => channel.type === 'voice');

  return (
    <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-ink-800 bg-ink-850">
      <div className="relative">
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          className="flex w-full items-center justify-between gap-2 border-b border-ink-800 px-4 py-3.5 text-left transition hover:bg-ink-800/70"
        >
          <span className="flex min-w-0 items-center gap-2">
            <GuildBadge guild={guild} />
            <span className="truncate font-display text-[0.95rem] font-semibold text-white">
              {guild.name}
            </span>
          </span>
          <ChevronDown
            size={16}
            className={`shrink-0 text-slate-400 transition ${menuOpen ? 'rotate-180' : ''}`}
          />
        </button>

        {menuOpen ? (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
            <div className="absolute left-3 right-3 top-[52px] z-30 animate-pop-in overflow-hidden rounded-xl border border-ink-600 bg-ink-750 p-1.5 shadow-panel">
              <MenuItem
                icon={<Settings size={15} />}
                label="Server settings"
                onClick={() => {
                  setMenuOpen(false);
                  openModal({ kind: 'guild-settings' });
                }}
              />
              <MenuItem
                icon={<Plus size={15} />}
                label="Invite people"
                onClick={() => {
                  setMenuOpen(false);
                  openModal({ kind: 'invite' });
                }}
              />
              <MenuItem
                icon={<UsersIcon />}
                label="Members"
                onClick={() => {
                  setMenuOpen(false);
                  store.set({ mobile: 'members' });
                }}
              />
              <div className="my-1 h-px bg-ink-650" />
              {canManage ? (
                <MenuItem
                  icon={<LogOut size={15} />}
                  label="Leave server"
                  tone="danger"
                  onClick={() => {
                    setMenuOpen(false);
                    if (window.confirm(`Leave ${guild.name}?`)) {
                      void api
                        .leaveGuild(guild.id)
                        .then(() => {
                          const state = store.get();
                          const remaining = state.guilds.filter((g) => g.id !== guild.id);
                          store.set({ guilds: remaining, activeGuildId: remaining[0]?.id ?? null });
                          toast('You left the server.', 'info');
                        })
                        .catch((error: Error) => toast(error.message, 'error'));
                    }
                  }}
                />
              ) : null}
            </div>
          </>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-3">
        <ChannelGroup
          label="Text channels"
          onAdd={
            canManage ? () => openModal({ kind: 'create-channel', type: 'text' }) : undefined
          }
          empty="No text channels yet."
        >
          {textChannels.map((channel) => (
            <TextChannelItem key={channel.id} guildId={guild.id} channelId={channel.id} />
          ))}
        </ChannelGroup>

        <ChannelGroup
          label="Voice channels"
          onAdd={
            canManage ? () => openModal({ kind: 'create-channel', type: 'voice' }) : undefined
          }
          empty="No voice channels yet."
        >
          {voiceChannels.map((channel) => (
            <VoiceChannelItem key={channel.id} guildId={guild.id} channelId={channel.id} />
          ))}
        </ChannelGroup>
      </div>

      <VoiceDock />
      <UserPanel />
    </aside>
  );
}

function UsersIcon() {
  return <PanelRight size={15} />;
}

function MenuItem({
  icon,
  label,
  onClick,
  tone = 'default',
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  tone?: 'default' | 'danger';
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition ${
        tone === 'danger'
          ? 'text-rose-300 hover:bg-rose-500/10'
          : 'text-slate-300 hover:bg-ink-650 hover:text-white'
      }`}
    >
      <span className="text-slate-500">{icon}</span>
      {label}
    </button>
  );
}

function ChannelGroup({
  label,
  onAdd,
  empty,
  children,
}: {
  label: string;
  onAdd?: () => void;
  empty: string;
  children: ReactNode;
}) {
  const items = Array.isArray(children) ? children : [children];
  const hasItems = items.filter(Boolean).length > 0;
  return (
    <div className="mb-5">
      <div className="mb-1 flex items-center justify-between px-2">
        <span className="text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
          {label}
        </span>
        {onAdd ? (
          <button
            type="button"
            onClick={onAdd}
            className="rounded p-0.5 text-slate-500 transition hover:bg-ink-700 hover:text-white"
            title={`Add a ${label.toLowerCase().slice(0, -1)}`}
          >
            <Plus size={15} />
          </button>
        ) : null}
      </div>
      {hasItems ? items : <p className="px-2 py-1 text-xs text-slate-600">{empty}</p>}
    </div>
  );
}

function TextChannelItem({ guildId, channelId }: { guildId: string; channelId: string }) {
  const active = useApp((state) => state.activeChannelId === channelId);
  const unread = useApp((state) => (active ? 0 : unreadCount(state, channelId)));
  const channel = useApp((state) => channelById(state, channelId)?.channel ?? null);
  const guild = useApp((state) => guildById(state, guildId));
  const me = useApp((state) => state.user);
  const menu = useContextMenu();
  const [renaming, setRenaming] = useState(false);

  if (!channel || !guild) return null;

  const mine = guild.members.find((member) => member.id === me?.id);
  const canManage =
    guild.role === 'owner' ||
    guild.role === 'admin' ||
    Boolean(mine?.permissions?.includes('manageChannels'));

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
        className={`group flex w-full items-center gap-2 rounded-lg px-2 py-[7px] text-left text-sm transition ${
          active
            ? 'bg-ink-700 text-white'
            : unread
              ? 'text-slate-100 hover:bg-ink-800'
              : 'text-slate-400 hover:bg-ink-800/70 hover:text-slate-200'
        }`}
      >
        <Hash size={16} className={`shrink-0 ${active ? 'text-slate-300' : 'text-slate-500'}`} />
        <span className={`min-w-0 flex-1 truncate ${unread ? 'font-semibold' : ''}`}>
          {channel.name}
        </span>
        {unread ? (
          <span className="rounded-full bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-ink-900">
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

function VoiceChannelItem({ guildId, channelId }: { guildId: string; channelId: string }) {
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

  const mine = guild.members.find((member) => member.id === me?.id);
  const canManage =
    guild.role === 'owner' ||
    guild.role === 'admin' ||
    Boolean(mine?.permissions?.includes('manageChannels'));

  const entries: MenuEntry[] = [
    {
      kind: 'item',
      label: connected ? 'Open room' : 'Join room',
      icon: <Volume2 size={14} />,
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
        className={`group flex w-full items-center gap-2 rounded-lg px-2 py-[7px] text-left text-sm transition ${
          connected
            ? 'bg-tide-500/10 text-tide-200'
            : 'text-slate-400 hover:bg-ink-800/70 hover:text-slate-200'
        }`}
      >
        <Volume2
          size={16}
          className={`shrink-0 ${connected ? 'text-tide-300' : 'text-slate-500'}`}
        />
        <span className="min-w-0 flex-1 truncate">{channel.name}</span>
        {occupants.length > 0 ? (
          <span className="text-[10px] font-semibold text-slate-500">{occupants.length}</span>
        ) : null}
      </button>

      {occupants.length > 0 ? (
        <div className="mb-1 ml-3 mt-0.5 space-y-0.5 border-l border-ink-700 pl-2.5">
          {occupants.map((occupant) => {
            const member = guild?.members.find((m) => m.id === occupant.userId);
            return (
              <div key={occupant.userId} className="flex items-center gap-2 py-0.5">
                <Avatar
                  name={member?.displayName ?? 'Member'}
                  color={member?.avatarColor ?? '#3ee0bb'}
                  size={20}
                  speaking={Boolean(speaking[occupant.userId])}
                  src={member?.avatarUrl}
                />
                <span className="min-w-0 flex-1 truncate text-xs text-slate-400">
                  {member?.displayName ?? 'Someone'}
                </span>
                {occupant.muted || occupant.deafened ? (
                  <MicOff size={11} className="shrink-0 text-slate-500" />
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

const EMPTY: never[] = [];

/* --------------------------------------------------------------- voice */

export function VoiceDock() {
  const voice = useApp((state) => state.voice);
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  const ping = useApp((state) => state.ping);
  const channel = useApp((state) =>
    state.voice.channelId ? channelById(state, state.voice.channelId)?.channel ?? null : null,
  );
  if (!voice.channelId && !voice.connecting) return null;

  return (
    <div className="mx-2 mb-2 rounded-xl border border-tide-500/25 bg-tide-500/[0.07] p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-tide-200">
            {voice.connecting
              ? 'Connecting…'
              : channel
                ? `Voice · ${channel.name}`
                : voice.channelId?.startsWith('dm:')
                  ? 'Voice call'
                  : 'Voice'}
          </p>
          <p className="flex items-center gap-1.5 text-[10px] text-slate-400">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                voice.connecting ? 'bg-amber-400' : 'bg-tide-400'
              }`}
            />
            {voice.connecting ? 'Opening microphone' : `${ping ?? '—'} ms`}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <IconButton
            active={voice.muted || voice.deafened}
            onClick={() => setMuted(!voice.muted)}
            title={voice.muted ? 'Unmute' : 'Mute'}
          >
            {voice.muted || voice.deafened ? <MicOff size={15} /> : <Mic size={15} />}
          </IconButton>
          <IconButton
            active={voice.deafened}
            onClick={() => setDeafened(!voice.deafened)}
            title={voice.deafened ? 'Undeafen' : 'Deafen'}
          >
            {voice.deafened ? <VolumeX size={15} /> : <Headphones size={15} />}
          </IconButton>
          {voice.channelId ? (
            <IconButton
              active={isScreenSharing()}
              onClick={() => {
                if (isScreenSharing()) void stopScreenShare();
                else void startScreenShare();
              }}
              title={isScreenSharing() ? 'Stop sharing' : 'Share screen'}
            >
              <MonitorUp size={15} />
            </IconButton>
          ) : null}
          <IconButton onClick={() => leaveVoice()} title="Disconnect" danger>
            <PhoneOff size={15} />
          </IconButton>
        </div>
      </div>
      <ScreenShareLayer />
    </div>
  );
}

/** The small picture window that shows every shared screen. */
function ScreenShareLayer() {
  const shares = screenShares();
  const me = useApp((state) => state.user);
  const guild = useApp((state) => guildById(state, state.activeGuildId));

  if (shares.length === 0) return null;

  function nameOf(userId: string) {
    const member = guild?.members.find((one) => one.id === userId);
    return member?.displayName ?? (me?.id === userId ? me.displayName : 'Someone');
  }

  return (
    <div className="fixed bottom-4 right-4 z-30 flex max-h-[70vh] w-[min(420px,80vw)] flex-col gap-2 overflow-y-auto">
      {shares.map((share) => (
        <div
          key={share.userId}
          className="overflow-hidden rounded-xl border border-ink-600 bg-ink-950 shadow-panel"
        >
          <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-slate-300">
            <MonitorUp size={12} className="text-tide-300" />
            <span className="truncate">{nameOf(share.userId)}</span>
            {share.local ? <span className="text-slate-500">· your screen</span> : null}
          </div>
          <ScreenVideo stream={share.stream} muted={share.local} />
        </div>
      ))}
    </div>
  );
}

function ScreenVideo({ stream, muted }: { stream: MediaStream; muted: boolean }) {
  return (
    <video
      autoPlay
      playsInline
      muted={muted}
      className="max-h-[46vh] w-full bg-ink-950 object-contain"
      ref={(element) => {
        if (!element) return;
        if (element.srcObject !== stream) element.srcObject = stream;
        void element.play().catch(() => undefined);
      }}
    />
  );
}

function IconButton({
  children,
  onClick,
  title,
  active,
  danger,
}: {
  children: ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`rounded-lg p-1.5 transition ${
        danger
          ? 'text-rose-300 hover:bg-rose-500/15'
          : active
            ? 'bg-tide-500/20 text-tide-200'
            : 'text-slate-400 hover:bg-ink-700 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}

/* ----------------------------------------------------------- user panel */

export function UserPanel() {
  const user = useApp((state) => state.user);
  const voice = useApp((state) => state.voice);
  const presence = useApp((state) => (state.user ? presenceOf(state, state.user.id) : 'offline'));
  const [menuOpen, setMenuOpen] = useState(false);

  if (!user) return null;

  async function changeStatus(status: PresenceStatus) {
    setMenuOpen(false);
    try {
      await api.updateMe({ status });
      store.set((state) => ({
        user: state.user ? { ...state.user, status } : state.user,
        presence: { ...state.presence, [user!.id]: status },
      }));
      const { send } = await import('../lib/socket');
      send({ type: 'status', status });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change status.', 'error');
    }
  }

  return (
    <div className="relative border-t border-ink-800 bg-ink-900/70 px-2 py-2">
      {menuOpen ? (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
          <div className="absolute bottom-full left-2 z-30 mb-1 w-52 animate-pop-in overflow-hidden rounded-xl border border-ink-600 bg-ink-750 p-1.5 shadow-panel">
            {(['online', 'idle', 'dnd', 'invisible'] as PresenceStatus[]).map((status) => (
              <button
                key={status}
                type="button"
                onClick={() => void changeStatus(status)}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-slate-300 hover:bg-ink-650 hover:text-white"
              >
                <StatusDot status={status} ring={false} />
                {STATUS_LABEL[status]}
              </button>
            ))}
            <div className="my-1 h-px bg-ink-650" />
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                openModal({ kind: 'user-settings' });
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-slate-300 hover:bg-ink-650 hover:text-white"
            >
              <Settings size={15} className="text-slate-500" />
              Account settings
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void api.logout().finally(() => window.location.reload());
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-rose-300 hover:bg-rose-500/10"
            >
              <LogOut size={15} />
              Sign out
            </button>
          </div>
        </>
      ) : null}

      <div className="flex items-center gap-2 rounded-xl px-1.5 py-1">
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          title="Set status"
        >
          <Avatar
            name={user.displayName}
            color={user.avatarColor}
            size={34}
            status={presence}
            src={user.avatarUrl}
          />
          <span className="min-w-0">
            <span className="block truncate text-[0.82rem] font-semibold text-slate-100">
              {user.displayName}
            </span>
            <span className="block truncate text-[10px] text-slate-500">@{user.username}</span>
          </span>
        </button>
        <IconButton
          onClick={() => setMuted(!voice.muted)}
          title={voice.muted ? 'Unmute' : 'Mute'}
          active={voice.muted}
        >
          {voice.muted ? <MicOff size={15} /> : <Mic size={15} />}
        </IconButton>
        <IconButton
          onClick={() => setDeafened(!voice.deafened)}
          title={voice.deafened ? 'Undeafen' : 'Deafen'}
          active={voice.deafened}
        >
          {voice.deafened ? <VolumeX size={15} /> : <Headphones size={15} />}
        </IconButton>
        <IconButton
          onClick={() => openModal({ kind: 'user-settings' })}
          title="Account settings"
        >
          <Settings size={15} />
        </IconButton>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- members */

export function MemberSidebar({ mobile = false }: { mobile?: boolean }) {
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const presence = useApp((state) => state.presence);
  const me = useApp((state) => state.user);
  const [openFor, setOpenFor] = useState<GuildMember | null>(null);
  const [query, setQuery] = useState('');
  const menu = useContextMenu();
  const bigServer = (guild?.members.length ?? 0) > 8;

  function memberEntries(member: GuildMember): MenuEntry[] {
    const self = member.id === me?.id;
    const entries: MenuEntry[] = [
      {
        kind: 'item',
        label: 'View profile',
        icon: <UsersIcon />,
        run: () => setOpenFor(member),
      },
    ];
    if (!self) {
      entries.push(
        {
          kind: 'item',
          label: 'Message',
          icon: <MessageSquare size={14} />,
          run: () => void openDmWith(member.id),
        },
        {
          kind: 'item',
          label: 'Mention',
          icon: <AtSign size={14} />,
          run: () =>
            void copyText(
              `@${member.username}`,
              'Mention copied. Paste it into the message box.',
            ),
        },
        {
          kind: 'item',
          label: 'Report',
          icon: <Flag size={14} />,
          danger: true,
          run: () =>
            openModal({
              kind: 'report',
              target: { userId: member.id, label: `@${member.username}` },
            }),
        },
      );
    }
    entries.push({
      kind: 'item',
      label: 'Copy username',
      icon: <Copy size={14} />,
      run: () => void copyText(member.username, 'Username copied.'),
    });
    return entries;
  }

  async function changeRole(member: GuildMember, role: 'admin' | 'member') {
    if (!guild) return;
    try {
      await api.setMemberRole(guild.id, member.id, role);
      toast(
        role === 'admin'
          ? `${member.displayName} is now an admin.`
          : `${member.displayName} is now a member.`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the role.', 'error');
    }
    setOpenFor(null);
  }

  async function removeMember(member: GuildMember) {
    if (!guild) return;
    try {
      await api.kickMember(guild.id, member.id);
      toast(`${member.displayName} was removed from the server.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not remove that member.', 'error');
    }
    setOpenFor(null);
  }

  async function giveServer(member: GuildMember) {
    if (!guild) return;
    try {
      await api.transferOwnership(guild.id, member.id);
      toast(`${member.displayName} now owns ${guild.name}.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not hand over the server.', 'error');
    }
    setOpenFor(null);
  }

  const groups = useMemo(() => {
    if (!guild) return [];
    const wanted = query.trim().toLowerCase();
    const online: typeof guild.members = [];
    const offline: typeof guild.members = [];
    for (const member of guild.members) {
      if (wanted) {
        const matches =
          member.displayName.toLowerCase().includes(wanted) ||
          member.username.toLowerCase().includes(wanted);
        if (!matches) continue;
      }
      const status = presence[member.id] ?? 'offline';
      if (status === 'offline') offline.push(member);
      else online.push(member);
    }
    return [
      { label: `Online — ${online.length}`, members: online },
      { label: `Offline — ${offline.length}`, members: offline },
    ].filter((group) => group.members.length > 0);
  }, [guild, presence, query]);

  if (!guild) return null;

  return (
    <aside
      className={
        mobile
          ? 'flex h-full w-full flex-col overflow-y-auto bg-ink-850 px-3 py-4'
          : 'hidden h-full w-[236px] shrink-0 flex-col overflow-y-auto border-l border-ink-800 bg-ink-850 px-3 py-4 xl:flex'
      }
    >
      {bigServer ? (
        <div className="relative mb-3">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="Find a member"
            aria-label="Find a member"
            className="w-full rounded-lg border border-ink-700 bg-ink-900/60 py-1.5 pl-7 pr-2 text-xs text-slate-200 outline-none transition placeholder:text-slate-600 focus:border-tide-500/60"
          />
        </div>
      ) : null}

      {groups.length === 0 && query.trim() ? (
        <p className="px-1 text-xs text-slate-500">No one matches “{query.trim()}”.</p>
      ) : null}

      {groups.map((group) => (
        <div key={group.label} className="mb-4">
          <p className="mb-2 px-1 text-[0.65rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
            {group.label}
          </p>
          <div className="space-y-0.5">
            {group.members.map((member) => {
              const status = presence[member.id] ?? 'offline';
              const roleColor = memberRoleColor(guild, member);
              return (
                <button
                  key={member.id}
                  type="button"
                  onClick={() => setOpenFor(member)}
                  onContextMenu={(event) => menu.openEvent(event, memberEntries(member))}
                  {...longPress((x, y) => menu.openAt(x, y, memberEntries(member)))}
                  className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left transition hover:bg-ink-800"
                >
                  <Avatar
                    name={member.displayName}
                    color={member.avatarColor}
                    size={30}
                    status={status}
                    src={member.avatarUrl}
                  />
                  <div className="min-w-0 flex-1">
                    <p
                      className={`truncate text-[0.82rem] font-medium ${
                        status === 'offline' ? 'text-slate-500' : roleColor ? '' : 'text-slate-200'
                      }`}
                      style={roleColor && status !== 'offline' ? { color: roleColor } : undefined}
                    >
                      {member.displayName}
                    </p>
                    {member.role !== 'member' ? (
                      <p className="flex items-center gap-1 text-[10px] text-slate-500">
                        {member.role === 'owner' ? <Crown size={10} /> : <Shield size={10} />}
                        {member.role === 'owner' ? 'Owner' : 'Admin'}
                      </p>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {openFor ? (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-ink-950/70 p-4"
          onClick={() => setOpenFor(null)}
        >
          <div
            className="w-full max-w-xs rounded-2xl border border-ink-700 bg-ink-850 p-4 shadow-panel"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="-m-4 mb-3 overflow-hidden rounded-t-2xl">
              <Banner src={openFor.bannerUrl} color={openFor.avatarColor} height={74} />
            </div>
            <div className="-mt-9 flex items-end gap-3">
              <span className="rounded-full ring-4 ring-ink-850">
                <Avatar
                  name={openFor.displayName}
                  color={openFor.avatarColor}
                  size={52}
                  status={presence[openFor.id] ?? 'offline'}
                  src={openFor.avatarUrl}
                />
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-100">{openFor.displayName}</p>
                <p className="truncate text-xs text-slate-500">
                  @{openFor.username} · {openFor.role === 'owner' ? 'Owner' : openFor.role === 'admin' ? 'Admin' : 'Member'}
                </p>
              </div>
            </div>

            {openFor.bio ? (
              <p className="mt-3 rounded-xl border border-ink-700 bg-ink-900/50 p-2.5 text-xs leading-relaxed text-slate-400">
                {openFor.bio}
              </p>
            ) : null}

            <div className="mt-4 space-y-1.5">
              {guild.role === 'owner' && openFor.role === 'member' ? (
                <Button variant="ghost" className="w-full justify-start" onClick={() => void changeRole(openFor, 'admin')}>
                  <Shield size={15} /> Make admin
                </Button>
              ) : null}
              {guild.role === 'owner' && openFor.role === 'admin' ? (
                <Button variant="ghost" className="w-full justify-start" onClick={() => void changeRole(openFor, 'member')}>
                  <Shield size={15} /> Make member
                </Button>
              ) : null}
              {guild.role === 'owner' && openFor.role !== 'owner' ? (
                <Button variant="ghost" className="w-full justify-start" onClick={() => void giveServer(openFor)}>
                  <Crown size={15} /> Hand over the server
                </Button>
              ) : null}
              {(guild.role === 'owner' && openFor.role !== 'owner') ||
              (guild.role === 'admin' && openFor.role === 'member') ? (
                <Button variant="ghost" className="w-full justify-start text-rose-300" onClick={() => void removeMember(openFor)}>
                  <LogOut size={15} /> Remove from server
                </Button>
              ) : null}
              {guild.role === 'member' || openFor.id === me?.id ? (
                <p className="px-1 text-[11px] leading-relaxed text-slate-500">
                  Only the owner and admins can change roles here.
                </p>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => setOpenFor(null)}
              className="mt-3 w-full rounded-lg border border-ink-700 py-2 text-xs text-slate-400 transition hover:text-slate-200"
            >
              Close
            </button>
          </div>
        </div>
      ) : null}
      {menu.element}
    </aside>
  );
}
