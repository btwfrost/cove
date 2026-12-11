import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { api } from '../../lib/api';
import { store, toast } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Button } from '../ui';

/** Live invite codes with their join counts. */
export function Invites({ guild }: { guild: Guild }) {
  const [invites, setInvites] = useState<{ code: string; uses: number; createdAt: number }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const canManage = guild.role === 'owner' || guild.role === 'admin';

  useEffect(() => {
    let alive = true;
    api
      .guildSettings(guild.id)
      .then((data) => {
        if (alive) setInvites(data.invites);
      })
      .catch(() => {
        if (alive) setInvites([]);
      });
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function rotate() {
    if (!window.confirm('Make a new code? The old one stops working at once.')) return;
    setBusy(true);
    try {
      const { code } = await api.rotateInvite(guild.id);
      setInvites([{ code, uses: 0, createdAt: Date.now() }]);
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild.id ? { ...entry, inviteCode: code } : entry,
        ),
      }));
      toast('New invite code made. The old one is dead.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make a code.', 'error');
    }
    setBusy(false);
  }

  async function revoke(code: string) {
    if (!window.confirm('Revoke this code? Anyone with the link cannot join with it.')) return;
    setBusy(true);
    try {
      await api.revokeInvite(guild.id, code);
      setInvites((list) => (list ?? []).filter((entry) => entry.code !== code));
      toast('Invite revoked.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not revoke it.', 'error');
    }
    setBusy(false);
  }

  async function copy(code: string) {
    const link = `${window.location.origin}/invite/${code}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(code);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      toast(link, 'info');
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-slate-400">
        Anyone with a link can join this server. Codes do not expire, so revoke one when it has
        gone too far.
      </p>

      {invites === null ? (
        <p className="text-sm text-slate-500">Loading invites…</p>
      ) : invites.length === 0 ? (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-4 text-sm text-slate-400">
          There is no live invite code.
          {canManage ? (
            <Button type="button" className="mt-3 w-full" disabled={busy} onClick={() => void rotate()}>
              Make an invite code
            </Button>
          ) : null}
        </div>
      ) : (
        <ul className="space-y-2">
          {invites.map((entry) => (
            <li key={entry.code} className="rounded-xl border border-ink-700 bg-ink-900/50 p-3">
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate text-sm text-slate-200">{entry.code}</code>
                <span className="shrink-0 text-[11px] text-slate-500">
                  {entry.uses} {entry.uses === 1 ? 'join' : 'joins'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Made {new Date(entry.createdAt).toLocaleDateString()}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void copy(entry.code)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:text-white"
                >
                  {copied === entry.code ? <Check size={13} /> : <Copy size={13} />}
                  {copied === entry.code ? 'Copied' : 'Copy link'}
                </button>
                {canManage ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void rotate()}
                      className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:text-white disabled:opacity-50"
                    >
                      Make new code
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void revoke(entry.code)}
                      className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-rose-300 transition hover:border-rose-500/40 disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="text-[11px] leading-relaxed text-slate-500">
        A member can still make a code from the invite dialog. Revoking here stops the old one.
      </p>
    </div>
  );
}
