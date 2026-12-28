import { useState, type ReactNode } from 'react';
import {
  BadgeCheck,
  Bell,
  CalendarDays,
  ChevronDown,
  LogOut,
  PanelRight,
  Plus,
  Settings,
  Shield,
} from 'lucide-react';
import { guildById, openModal, store, toast, useApp } from '../../lib/store';
import { api } from '../../lib/api';
import { removeGuild } from '../../lib/chat';
import { Logo } from '../ui';
import { ChannelList } from './channelCategories';
import { canManageChannels } from './channelState';
import { UserPanel } from './userPanel';
import { VoiceDock } from './voiceDock';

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

export function ChannelSidebar() {
  const guildId = useApp((state) => state.activeGuildId);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const userId = useApp((state) => state.user?.id);
  const [menuOpen, setMenuOpen] = useState(false);

  if (!guild || !guildId) {
    return (
      <aside data-channel-sidebar className="flex h-full min-w-0 flex-1 flex-col bg-ink-850 md:w-[240px] md:flex-none">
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

  const canManage = canManageChannels(guild, userId);

  return (
    <aside data-channel-sidebar className="flex h-full min-w-0 flex-1 flex-col bg-ink-850 md:w-[240px] md:flex-none md:border-r md:border-white/[0.04]">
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
                icon={<CalendarDays size={15} />}
                label="Events"
                onClick={() => {
                  setMenuOpen(false);
                  openModal({ kind: 'guild-settings', tab: 'events' });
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
              {guild.role !== 'owner' ? (
                <>
                  <div className="my-1 h-px bg-ink-650" />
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
                            removeGuild(guild.id);
                            toast('You left the server.', 'info');
                          })
                          .catch((error: Error) => toast(error.message, 'error'));
                      }
                    }}
                  />
                </>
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
