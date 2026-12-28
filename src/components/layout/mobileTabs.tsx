import { Bell, MessageSquare, Server, User } from 'lucide-react';
import {
  incomingDmRequests,
  incomingRequests,
  openDms,
  openModal,
  store,
  unreadCount,
  useApp,
} from '../../lib/store';

function Badge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="absolute -right-2.5 -top-1.5 min-w-[16px] rounded-full border-2 border-[#111214] bg-[#f23f43] px-1 text-center text-[10px] font-bold leading-[14px] text-white">
      {count > 99 ? '99+' : count > 9 ? '9+' : count}
    </span>
  );
}

/** Discord-style bottom tabs for phones. The drawer and views stay above them. */
export function MobileTabs() {
  const view = useApp((state) => state.view);
  const modalKind = useApp((state) => state.modal.kind);
  const dmBadge = useApp(
    (state) =>
      state.dms.reduce((total, entry) => total + Math.max(0, entry.unread), 0) +
      incomingRequests(state) +
      incomingDmRequests(state),
  );
  const channelBadge = useApp((state) =>
    state.guilds.reduce(
      (total, guild) =>
        total +
        guild.channels.filter(
          (channel) =>
            (channel.type === 'text' || channel.type === 'forum') &&
            channel.id !== state.activeChannelId &&
            unreadCount(state, channel.id) > 0,
        ).length,
      0,
    ),
  );

  function openServers() {
    const state = store.get();
    const guild =
      state.guilds.find((entry) => entry.id === state.activeGuildId) ?? state.guilds[0];
    if (!guild) {
      openModal({ kind: 'create-guild' });
      return;
    }
    // Keep a voice channel the reader is in; the drawer only needs to open.
    const selected = guild.channels.some((channel) => channel.id === state.activeChannelId)
      ? state.activeChannelId
      : ((guild.channels.find((channel) => channel.type === 'text') ??
          guild.channels.find((channel) => channel.type === 'forum'))?.id ?? state.activeChannelId);
    store.set({
      view: 'guild',
      activeGuildId: guild.id,
      activeChannelId: selected,
      activeDmId: null,
      mobile: 'channels',
    });
  }

  const tabs = [
    {
      key: 'servers',
      label: 'Servers',
      icon: Server,
      active: view === 'guild',
      onClick: openServers,
    },
    {
      key: 'messages',
      label: 'Messages',
      icon: MessageSquare,
      active: view === 'dms' || view === 'friends',
      onClick: openDms,
      badge: dmBadge,
    },
    {
      key: 'notifications',
      label: 'Notifications',
      icon: Bell,
      active: modalKind === 'inbox',
      onClick: () => openModal({ kind: 'inbox' }),
      badge: channelBadge,
    },
    {
      key: 'you',
      label: 'You',
      icon: User,
      active: modalKind === 'user-settings' || modalKind === 'guild-settings',
      onClick: () => openModal({ kind: 'user-settings' }),
    },
  ];

  return (
    <nav
      data-mobile-tabs
      aria-label="Mobile navigation"
      className="relative z-30 flex shrink-0 items-stretch border-t border-white/[0.06] bg-[#111214] pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {tabs.map(({ key, label, icon: Icon, active, onClick, badge }) => (
        <button
          key={key}
          type="button"
          onClick={onClick}
          aria-label={label}
          aria-current={active ? 'page' : undefined}
          className={`relative flex h-[54px] flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[10px] font-semibold transition active:bg-white/[0.04] ${
            active ? 'text-white' : 'text-[#80848e] hover:text-[#dbdee1]'
          }`}
        >
          <span
            aria-hidden="true"
            className={`absolute top-0 h-0.5 w-8 rounded-full transition ${active ? 'bg-white' : 'bg-transparent'}`}
          />
          <span className="relative">
            <Icon size={21} />
            {badge === undefined ? null : <Badge count={badge} />}
          </span>
          <span>{label}</span>
        </button>
      ))}
    </nav>
  );
}
