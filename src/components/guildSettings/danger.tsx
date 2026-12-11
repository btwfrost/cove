import { useState } from 'react';
import { LogOut, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { removeGuild } from '../../lib/chat';
import { closeModal, toast } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Button } from '../ui';

/** Leaving the server, and deleting it for everyone. */
export function Danger({ guild }: { guild: Guild }) {
  const [busy, setBusy] = useState(false);

  async function leave() {
    if (!window.confirm(`Leave ${guild.name}? You can rejoin with an invite.`)) return;
    setBusy(true);
    try {
      await api.leaveGuild(guild.id);
      removeGuild(guild.id);
      toast('You left the server.', 'info');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not leave.', 'error');
      setBusy(false);
    }
  }

  async function destroy() {
    if (!window.confirm(`Delete ${guild.name} for everyone? All channels and messages go. This cannot be undone.`)) {
      return;
    }
    setBusy(true);
    try {
      await api.deleteGuild(guild.id);
      removeGuild(guild.id);
      toast('Server deleted.', 'info');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete it.', 'error');
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-semibold text-slate-200">Leave this server</p>
        <p className="mt-1 text-xs text-slate-500">
          {guild.role === 'owner'
            ? 'The owner cannot leave. Hand the server to someone else first.'
            : 'Your messages stay. You need a new invite to come back.'}
        </p>
        <Button
          type="button"
          variant="ghost"
          className="mt-3"
          disabled={busy || guild.role === 'owner'}
          onClick={() => void leave()}
        >
          <LogOut size={15} /> Leave server
        </Button>
      </div>

      {guild.role === 'owner' ? (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-4">
          <p className="text-sm font-semibold text-rose-200">Delete this server</p>
          <p className="mt-1 text-xs leading-relaxed text-rose-200/70">
            Every channel, message, invite and role is removed for everyone. There is no undo and no
            export.
          </p>
          <Button type="button" variant="danger" className="mt-3" disabled={busy} onClick={() => void destroy()}>
            <Trash2 size={15} /> Delete {guild.name}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
