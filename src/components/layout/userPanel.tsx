import { useState } from 'react';
import { Gem, Headphones, LogOut, Mic, MicOff, Settings, VolumeX } from 'lucide-react';
import { openModal, presenceOf, store, toast, useApp } from '../../lib/store';
import { api } from '../../lib/api';
import { setDeafened, setMuted } from '../../lib/voice';
import type { PresenceStatus } from '../../lib/types';
import { Avatar, STATUS_LABEL, StatusDot } from '../ui';
import { IconButton } from './iconButton';
import { PlanBadge } from '../support';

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
      const { send } = await import('../../lib/socket');
      send({ type: 'status', status });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change status.', 'error');
    }
  }

  return (
    <div className="relative border-t border-ink-800 bg-ink-900/70 px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-2 md:pb-2">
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
                openModal({ kind: 'user-settings', tab: 'account' });
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-tide-300 hover:bg-tide-500/10"
            >
              <Gem size={15} />
              Plans and upgrade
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
          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2 text-left md:min-h-0"
          title={`${user.displayName} (@${user.username}) — status and settings`}
        >
          <Avatar
            name={user.displayName}
            color={user.avatarColor}
            size={34}
            status={presence}
            src={user.avatarUrl}
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1 truncate text-[0.82rem] font-semibold text-slate-100">
              <span className="truncate">{user.displayName}</span>
              <PlanBadge plan={user.plan} />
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
      </div>
    </div>
  );
}
