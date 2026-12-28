import { useState } from 'react';
import { Gem, Headphones, LogOut, Mic, MicOff, Settings, Smile, VolumeX } from 'lucide-react';
import { openModal, presenceOf, store, toast, useApp } from '../../lib/store';
import { api } from '../../lib/api';
import { setDeafened, setMuted } from '../../lib/voice';
import type { PresenceStatus } from '../../lib/types';
import { Avatar, STATUS_LABEL, StatusDot } from '../ui';
import { IconButton } from './iconButton';
import { PlanBadge } from '../support';
import { customStatusLabel } from '../../lib/customStatus';

/* ----------------------------------------------------------- user panel */

export function UserPanel() {
  const user = useApp((state) => state.user);
  const voice = useApp((state) => state.voice);
  const presence = useApp((state) => (state.user ? presenceOf(state, state.user.id) : 'offline'));
  const [menuOpen, setMenuOpen] = useState(false);

  if (!user) return null;
  const customStatus = customStatusLabel(user.customStatus);

  async function changeStatus(status: PresenceStatus) {
    setMenuOpen(false);
    try {
      await api.updateMe({ status });
      store.set((state) => ({
        user: state.user ? { ...state.user, status } : state.user,
        presence: { ...state.presence, [user!.id]: status },
      }));
      const { send } = await import('../../lib/socket');
      send({ type: 'status', status });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change status.', 'error');
    }
  }

  const menuItem =
    'flex w-full items-center gap-2.5 rounded-[4px] px-2 py-1.5 text-left text-[13px] font-medium transition';

  return (
    <div data-user-panel className="relative flex h-[52px] shrink-0 items-center gap-1 bg-[#232428] px-2">
      {menuOpen ? (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
          <div className="absolute bottom-full left-2 z-30 mb-1 w-56 animate-pop-in overflow-hidden rounded-md border border-ink-900 bg-[#111214] p-1.5 shadow-panel">
            <p className="px-2 pb-1 pt-0.5 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
              Status
            </p>
            {(['online', 'idle', 'dnd', 'invisible'] as PresenceStatus[]).map((status) => (
              <button
                key={status}
                type="button"
                onClick={() => void changeStatus(status)}
                className={`${menuItem} text-[#b5bac1] hover:bg-ink-650 hover:text-white`}
              >
                <StatusDot status={status} ring={false} size={10} />
                {status === 'idle' ? 'Idle' : status === 'dnd' ? 'Do Not Disturb' : STATUS_LABEL[status]}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                openModal({ kind: 'custom-status' });
              }}
              className={`${menuItem} text-[#b5bac1] hover:bg-ink-650 hover:text-white`}
            >
              <Smile size={15} className="text-ink-400" />
              Set custom status
            </button>
            <div className="my-1 h-px bg-ink-650" />
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                openModal({ kind: 'user-settings' });
              }}
              className={`${menuItem} text-[#b5bac1] hover:bg-ink-650 hover:text-white`}
            >
              <Settings size={15} className="text-ink-400" />
              Account settings
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                openModal({ kind: 'user-settings', tab: 'account' });
              }}
              className={`${menuItem} text-tide-300 hover:bg-tide-500 hover:text-white`}
            >
              <Gem size={15} />
              Plans and upgrade
            </button>
            <div className="my-1 h-px bg-ink-650" />
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void api.logout().finally(() => window.location.reload());
              }}
              className={`${menuItem} text-[#f23f43] hover:bg-[#da373c] hover:text-white`}
            >
              <LogOut size={15} />
              Sign out
            </button>
          </div>
        </>
      ) : null}

      <button
        type="button"
        onClick={() => setMenuOpen((open) => !open)}
        className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2 rounded-[4px] px-1 py-1 text-left transition hover:bg-ink-750/60 md:min-h-0"
        title={`${user.displayName} (@${user.username}) — status and settings`}
      >
        <Avatar
          name={user.displayName}
          color={user.avatarColor}
          size={32}
          status={presence}
          src={user.avatarUrl}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1 truncate text-[13px] font-semibold leading-4 text-white">
            <span className="truncate">{user.displayName}</span>
            <PlanBadge plan={user.plan} />
          </span>
          {customStatus ? (
            <span
              className="block truncate text-[11px] leading-4 text-[#b5bac1]"
              title={customStatus}
            >
              {customStatus}
            </span>
          ) : (
            <span className="block truncate text-[11px] leading-4 text-[#b5bac1]">
              @{user.username}
            </span>
          )}
        </span>
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        <span className={voice.muted ? 'text-[#f23f43]' : 'text-[#b5bac1]'}>
          <IconButton
            onClick={() => setMuted(!voice.muted)}
            title={voice.muted ? 'Unmute' : 'Mute'}
            active={voice.muted}
          >
            {voice.muted ? <MicOff size={18} /> : <Mic size={18} />}
          </IconButton>
        </span>
        <span className={voice.deafened ? 'text-[#f23f43]' : 'text-[#b5bac1]'}>
          <IconButton
            onClick={() => setDeafened(!voice.deafened)}
            title={voice.deafened ? 'Undeafen' : 'Deafen'}
            active={voice.deafened}
          >
            {voice.deafened ? <VolumeX size={18} /> : <Headphones size={18} />}
          </IconButton>
        </span>
        <span className="user-panel-settings hidden md:inline-flex">
          <IconButton
            onClick={() => {
              setMenuOpen(false);
              openModal({ kind: 'user-settings' });
            }}
            title="Account settings"
          >
            <Settings size={18} />
          </IconButton>
        </span>
      </div>
    </div>
  );
}
