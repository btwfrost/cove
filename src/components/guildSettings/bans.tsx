import { useEffect, useState } from 'react';
import { Gavel, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import { fullStamp } from '../../lib/time';
import type { Guild, GuildBan } from '../../lib/types';
import { Avatar } from '../ui';

/** People who cannot join again until an admin lifts the ban. */
export function Bans({ guild }: { guild: Guild }) {
  const [bans, setBans] = useState<GuildBan[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  async function load() {
    setError('');
    try {
      const data = await api.guildBans(guild.id);
      setBans(data.bans);
    } catch (reason) {
      setBans([]);
      setError(reason instanceof Error ? reason.message : 'Could not load the ban list.');
    }
  }

  useEffect(() => {
    void load();
    // A ban in another tab or by another admin shows after this screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id]);

  async function unban(ban: GuildBan) {
    setBusy(ban.userId);
    try {
      await api.unbanMember(guild.id, ban.userId);
      setBans((list) => (list ?? []).filter((entry) => entry.userId !== ban.userId));
      toast(`${ban.displayName} can join again.`, 'success');
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : 'Could not lift the ban.', 'error');
    }
    setBusy(null);
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-200">Bans</h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            A banned person leaves the server and cannot use an invite to return. Their account and
            other servers are not affected.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-tide-500/50 hover:text-white"
        >
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {error ? (
        <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {error}
        </p>
      ) : null}

      {bans === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : bans.length === 0 ? (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 px-3 py-6 text-center">
          <Gavel size={20} className="mx-auto text-slate-600" />
          <p className="mt-2 text-sm text-slate-400">No one is banned.</p>
          <p className="mt-1 text-xs text-slate-500">
            Ban a person from the Members tab or from their menu in the member list.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-ink-700/70 rounded-xl border border-ink-700">
          {bans.map((ban) => (
            <li key={ban.userId} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <Avatar
                name={ban.displayName}
                color={ban.avatarColor}
                size={32}
                src={ban.avatarUrl}
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-slate-200">{ban.displayName}</p>
                <p className="truncate text-[11px] text-slate-500">
                  @{ban.username} · {fullStamp(ban.createdAt)}
                </p>
                {ban.reason ? (
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">{ban.reason}</p>
                ) : null}
              </div>
              <button
                type="button"
                disabled={busy === ban.userId}
                onClick={() => void unban(ban)}
                className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-tide-500/50 hover:text-white disabled:opacity-50"
              >
                {busy === ban.userId ? 'Working…' : 'Unban'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
