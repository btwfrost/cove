import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BadgeCheck,
  Bell,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Hash,
  Link2,
  LogOut,
  MicOff,
  PanelRight,
  Pencil,
  Plus,
  Settings,
  Shield,
  ShieldCheck,
  Trash2,
  Volume2,
} from 'lucide-react';
import {
  applyBootstrap,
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
import type { ChannelCategory, Guild } from '../../lib/types';
import { Avatar, Logo } from '../ui';
import {
  SLOW_CHOICES,
  channelLink,
  copyText,
  deleteChannelWith,
  setSlowMode,
} from './actions';
import { UserPanel } from './userPanel';
import { VoiceDock } from './voiceDock';

/* -------------------------------------------------------------- sidebar */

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
      className={`flex w-full items-center gap-2 rounded-[4px] px-2 py-1.5 text-left text-[13px] font-medium transition ${
        tone === 'danger'
          ? 'text-[#f23f43] hover:bg-[#da373c] hover:text-white'
          : 'text-[#b5bac1] hover:bg-ink-650 hover:text-white'
      }`}
    >
      <span className="text-ink-400">{icon}</span>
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
    <div className="mb-4">
      <div className="mb-0.5 flex h-7 items-center justify-between px-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
          {label}
        </span>
        {onAdd ? (
          <button
            type="button"
            onClick={onAdd}
            className="rounded p-0.5 text-ink-400 transition hover:text-white"
            title={`Add a ${label.toLowerCase().slice(0, -1)}`}
          >
            <Plus size={14} />
          </button>
        ) : null}
      </div>
      {hasItems ? items : <p className="px-2 py-1 text-xs text-ink-500">{empty}</p>}
    </div>
  );
}

/* ---------------------------------------------------------- categories */

/** Which folders are folded, remembered per server. */
function useCollapsedFolders(guildId: string) {
  const key = `cove:folders:${guildId}`;
  const [closed, setClosed] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      setClosed(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      setClosed([]);
    }
  }, [key]);
  function toggle(id: string) {
    setClosed((list) => {
      const next = list.includes(id) ? list.filter((one) => one !== id) : [...list, id];
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* a full or blocked storage just forgets the fold */
      }
      return next;
    });
  }
  return { closed, toggle };
}

/** Menu lines that put a channel in a folder, or back at the top. */
function categoryChoices(
  guildId: string,
  channelId: string,
  current: string | null,
  categories: ChannelCategory[] | undefined,
): MenuEntry[] {
  return [
    {
      kind: 'item',
      label: 'No category',
      run: () => void moveToCategory(guildId, channelId, null, current),
    },
    ...[...(categories ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((category) => ({
        kind: 'item' as const,
        label: category.name,
        run: () => void moveToCategory(guildId, channelId, category.id, current),
      })),
  ];
}

/** Moves one channel into a category, or out of every category. */
async function moveToCategory(
  guildId: string,
  channelId: string,
  categoryId: string | null,
  current: string | null,
) {
  if ((current ?? null) === categoryId) return;
  try {
    await api.updateChannel(channelId, { categoryId });
    store.set((state) => ({
      guilds: state.guilds.map((guild) =>
        guild.id === guildId
          ? {
              ...guild,
              channels: guild.channels.map((channel) =>
                channel.id === channelId ? { ...channel, categoryId } : channel,
              ),
            }
          : guild,
      ),
    }));
    toast(categoryId ? 'Channel moved.' : 'Channel moved out of its category.', 'success');
    // The server also sends the new layout; a fresh copy keeps every client equal.
    void api.bootstrap().then(applyBootstrap).catch(() => undefined);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not move the channel.', 'error');
  }
}

/** The category a channel sits in right now, or null. */
function categoryOf(guildId: string, channelId: string): string | null {
  const guild = store.get().guilds.find((one) => one.id === guildId);
  return guild?.channels.find((channel) => channel.id === channelId)?.categoryId ?? null;
}

/** Starts a channel drag; the folder headers and the loose list accept it. */
function startChannelDrag(event: React.DragEvent, channelId: string) {
  event.dataTransfer.setData('text/cove-channel', channelId);
  event.dataTransfer.effectAllowed = 'move';
}

/** Reads the dragged channel id from a drop. */
function draggedChannel(event: React.DragEvent): string | null {
  return event.dataTransfer.getData('text/cove-channel') || null;
}

/** One folder: a folded header and, when open, its channels. */
function CategoryBlock({
  guildId,
  categoryId,
  name,
  closed,
  onToggle,
  canManage,
  children,
  empty,
}: {
  guildId: string;
  categoryId: string;
  name: string;
  closed: boolean;
  onToggle: () => void;
  canManage: boolean;
  children: ReactNode;
  empty: boolean;
}) {
  const menu = useContextMenu();
  const [over, setOver] = useState(false);
  const entries: MenuEntry[] = canManage
    ? [
        {
          kind: 'item',
          label: 'New text channel',
          icon: <Hash size={14} />,
          run: () =>
            openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'text' }),
        },
        {
          kind: 'item',
          label: 'New voice channel',
          icon: <Volume2 size={14} />,
          run: () =>
            openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'voice' }),
        },
        { kind: 'separator' },
        {
          kind: 'item',
          label: 'Rename category',
          icon: <Pencil size={14} />,
          run: () =>
            openModal({ kind: 'category-name', guildId, categoryId, initial: name }),
        },
        {
          kind: 'item',
          label: 'Delete category',
          icon: <Trash2 size={14} />,
          danger: true,
          run: () => openModal({ kind: 'category-delete', guildId, categoryId, name }),
        },
      ]
    : [];

  const items = Array.isArray(children) ? children.filter(Boolean) : [children].filter(Boolean);
  return (
    <div
      className={`mb-3 rounded-[4px] transition ${over ? 'bg-tide-500/10' : ''}`}
      onDragOver={(event) => {
        if (!Array.from(event.dataTransfer.types).includes('text/cove-channel')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        const dragged = draggedChannel(event);
        if (dragged) moveToCategory(guildId, dragged, categoryId, categoryOf(guildId, dragged));
      }}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle();
          }
        }}
        onContextMenu={(event) => menu.openEvent(event, entries)}
        {...longPress((x, y) => menu.openAt(x, y, entries))}
        className={`group flex min-h-[32px] w-full cursor-pointer select-none items-center gap-0.5 rounded-[4px] px-1 py-0.5 text-[11px] font-semibold uppercase tracking-[0.02em] transition md:min-h-0 ${
          over
            ? 'bg-tide-500/20 text-white ring-1 ring-tide-400/50'
            : 'text-ink-400 hover:text-[#dbdee1]'
        }`}
      >
        {closed ? (
          <ChevronRight size={12} className="shrink-0" />
        ) : (
          <ChevronDown size={12} className="shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {canManage ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'text' });
            }}
            title="Add a channel here"
            aria-label={`Add a channel to ${name}`}
            className="rounded p-0.5 text-ink-400 opacity-0 transition hover:bg-ink-650 hover:text-white focus:opacity-100 group-hover:opacity-100"
          >
            <Plus size={14} />
          </button>
        ) : null}
      </div>
      {closed ? null : empty ? (
        <p className="px-2 py-1 text-xs text-ink-500">No channels here yet.</p>
      ) : (
        <div className="mt-0.5 space-y-[2px]">{items}</div>
      )}
      {menu.element}
    </div>
  );
}

/** The channel list: loose channels first, then the folders in order. */
function ChannelList({ guild, canManage }: { guild: Guild; canManage: boolean }) {
  const { closed, toggle } = useCollapsedFolders(guild.id);
  const categories = [...(guild.categories ?? [])].sort((a, b) => a.position - b.position);
  const loose = guild.channels.filter((channel) => !channel.categoryId);
  const looseText = loose.filter((channel) => channel.type === 'text');
  const looseVoice = loose.filter((channel) => channel.type === 'voice');
  const showGroups = loose.length > 0 || categories.length === 0;
  const [overLoose, setOverLoose] = useState(false);

  return (
    <div className="flex-1 overflow-y-auto px-2 pb-4 pt-2">
      {showGroups ? (
        <div
          className={`rounded-[4px] transition ${overLoose ? 'bg-tide-500/10 ring-1 ring-tide-400/40' : ''}`}
          onDragOver={(event) => {
            if (!Array.from(event.dataTransfer.types).includes('text/cove-channel')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setOverLoose(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOverLoose(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            setOverLoose(false);
            const dragged = draggedChannel(event);
            if (dragged) moveToCategory(guild.id, dragged, null, categoryOf(guild.id, dragged));
          }}
        >
          <ChannelGroup
            label="Text channels"
            onAdd={
              canManage ? () => openModal({ kind: 'create-channel', type: 'text' }) : undefined
            }
            empty="No text channels yet."
          >
            {looseText.map((channel) => (
              <div
                key={channel.id}
                draggable
                onDragStart={(event) => startChannelDrag(event, channel.id)}
                className="cursor-grab active:cursor-grabbing"
              >
                <TextChannelItem guildId={guild.id} channelId={channel.id} />
              </div>
            ))}
          </ChannelGroup>

          <ChannelGroup
            label="Voice channels"
            onAdd={
              canManage ? () => openModal({ kind: 'create-channel', type: 'voice' }) : undefined
            }
            empty="No voice channels yet."
          >
            {looseVoice.map((channel) => (
              <div
                key={channel.id}
                draggable
                onDragStart={(event) => startChannelDrag(event, channel.id)}
                className="cursor-grab active:cursor-grabbing"
              >
                <VoiceChannelItem guildId={guild.id} channelId={channel.id} />
              </div>
            ))}
          </ChannelGroup>
        </div>
      ) : null}

      {categories.map((category) => {
        const inside = guild.channels
          .filter((channel) => channel.categoryId === category.id)
          .sort((a, b) => (a.type === b.type ? 0 : a.type === 'text' ? -1 : 1));
        return (
          <CategoryBlock
            key={category.id}
            guildId={guild.id}
            categoryId={category.id}
            name={category.name}
            closed={closed.includes(category.id)}
            onToggle={() => toggle(category.id)}
            canManage={canManage}
            empty={inside.length === 0}
          >
            {inside.map((channel) => (
              <div
                key={channel.id}
                draggable
                onDragStart={(event) => startChannelDrag(event, channel.id)}
                className="cursor-grab active:cursor-grabbing"
              >
                {channel.type === 'text' ? (
                  <TextChannelItem guildId={guild.id} channelId={channel.id} />
                ) : (
                  <VoiceChannelItem guildId={guild.id} channelId={channel.id} />
                )}
              </div>
            ))}
          </CategoryBlock>
        );
      })}

      {canManage ? (
        <button
          type="button"
          onClick={() => openModal({ kind: 'category-name', guildId: guild.id })}
          className="mb-2 flex min-h-[32px] w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400 transition hover:bg-ink-750/60 hover:text-white md:min-h-0"
        >
          <Plus size={13} /> Category
        </button>
      ) : null}
    </div>
  );
}

export function ChannelSidebar() {
  const guildId = useApp((state) => state.activeGuildId);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const [menuOpen, setMenuOpen] = useState(false);

  if (!guild || !guildId) {
    return (
      <aside className="flex h-full min-w-0 flex-1 flex-col bg-ink-850 md:w-[240px] md:flex-none">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <Logo size={38} />
          <p className="text-sm text-slate-400">Pick a server to start, or make your own.</p>
          <button
            type="button"
            onClick={() => openModal({ kind: 'create-guild' })}
            className="rounded-[3px] bg-tide-400 px-4 py-2 text-sm font-semibold text-white hover:bg-tide-500"
          >
            Create a server
          </button>
        </div>
        <UserPanel />
      </aside>
    );
  }

  const canManage = guild.role === 'owner' || guild.role === 'admin';

  return (
    <aside className="flex h-full min-w-0 flex-1 flex-col bg-ink-850 md:w-[248px] md:flex-none md:border-r md:border-white/[0.04]">
      <div className="relative">
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
                    className="flex h-12 w-full items-center justify-between gap-2 px-4 text-left shadow-[0_1px_0_rgba(0,0,0,0.2)] transition hover:bg-ink-750/60"
        >

          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[15px] font-semibold leading-5 text-white">
              {guild.name}
            </span>
            {guild.directoryOfficial ? (
              <BadgeCheck
                size={15}
                role="img"
                aria-label="Official Cove server"
                className="shrink-0 text-tide-300"
              />
            ) : null}
          </span>
          <ChevronDown
            size={16}
            className={`shrink-0 text-[#b5bac1] transition ${menuOpen ? 'rotate-180' : ''}`}
          />
        </button>

        {menuOpen ? (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
            <div className="absolute left-2 right-2 top-[48px] z-30 animate-pop-in overflow-hidden rounded-md border border-ink-900 bg-[#111214] p-1.5 shadow-panel">
              <MenuItem
                icon={<Settings size={15} />}
                label="Server settings"
                onClick={() => {
                  setMenuOpen(false);
                  openModal({ kind: 'guild-settings' });
                }}
              />
              <MenuItem
                icon={<Shield size={15} />}
                label="Roles"
                onClick={() => {
                  setMenuOpen(false);
                  openModal({ kind: 'guild-settings', tab: 'roles' });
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
                icon={<Bell size={15} />}
                label="Inbox"
                onClick={() => {
                  setMenuOpen(false);
                  openModal({ kind: 'inbox' });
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

      <ChannelList guild={guild} canManage={canManage} />

      <VoiceDock />
      <UserPanel />
    </aside>
  );
}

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

function TextChannelItem({ guildId, channelId }: { guildId: string; channelId: string }) {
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
    }, 120);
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
        <Volume2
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

const EMPTY: never[] = [];
