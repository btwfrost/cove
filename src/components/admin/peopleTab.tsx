import { useEffect, useState } from 'react';
import { ShieldAlert, UserCheck } from 'lucide-react';
import { api } from '../../lib/api';
import type { OperatorUser } from './shared';

type PeopleTabProps = {
  onNotice: (message: string) => void;
  onError: (message: string) => void;
};

function untilText(user: OperatorUser): string {
  if (!user.suspendedUntil) return 'Suspended permanently';
  return `Suspended until ${new Date(user.suspendedUntil).toLocaleString()}`;
}

export function PeopleTab({ onNotice, onError }: PeopleTabProps) {
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<OperatorUser[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [hours, setHours] = useState('168');
  const [busy, setBusy] = useState<string | null>(null);

  async function load(search = query) {
    setLoading(true);
    try {
      const data = await api.operatorUsers(search);
      setUsers(data.users);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not load people.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load('');
    // Load the newest accounts once, when the tab opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function search(event: React.FormEvent) {
    event.preventDefault();
    await load(query);
  }

  async function suspend(user: OperatorUser) {
    if (busy || reason.trim().length < 3) return;
    setBusy(user.id);
    onError('');
    onNotice('');
    try {
      const result = await api.suspendUser(user.id, {
        reason: reason.trim(),
        durationHours: hours === 'permanent' ? null : Number(hours),
      });
      setUsers((list) =>
        (list ?? []).map((one) =>
          one.id === user.id
            ? {
                ...one,
                suspended: true,
                suspensionExpired: false,
                suspendedAt: Date.now(),
                suspendedUntil: result.suspendedUntil,
                suspensionReason: result.suspensionReason,
              }
            : one,
        ),
      );
      setOpenId(null);
      setReason('');
      onNotice(`@${user.username} is suspended and signed out on every device.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not suspend that account.');
    } finally {
      setBusy(null);
    }
  }

  async function unsuspend(user: OperatorUser) {
    if (busy) return;
    setBusy(user.id);
    onError('');
    onNotice('');
    try {
      await api.unsuspendUser(user.id);
      setUsers((list) =>
        (list ?? []).map((one) =>
          one.id === user.id
            ? {
                ...one,
                suspended: false,
                suspensionExpired: false,
                suspendedUntil: null,
                suspensionReason: null,
              }
            : one,
        ),
      );
      onNotice(`@${user.username} can sign in again.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not clear that suspension.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-4 space-y-3">
      <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
        Suspend an account to stop it from signing in, posting or using voice. A suspension
        closes every signed-in session and socket. Every change is kept in the audit log.
      </p>
      <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-end gap-2">
        <div className="min-w-[200px] flex-1">
          <label htmlFor="operator-people-search" className="mb-1 block text-xs text-slate-400">
            Search people
          </label>
          <input
            id="operator-people-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Username or display name"
            className="w-full rounded-lg border border-ink-700 bg-ink-900/70 px-3 py-2 text-sm text-slate-200 outline-none focus:border-tide-500/60"
          />
        </div>
        <button
          type="submit"
          disabled={loading}
          className="rounded-lg border border-ink-600 px-3 py-2 text-sm text-slate-200 transition hover:border-ink-500 hover:text-white disabled:opacity-50"
        >
          {loading ? 'Searching…' : 'Find people'}
        </button>
      </form>
      <ul className="space-y-2">
        {users === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
        {users?.length === 0 ? (
          <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
            No accounts found.
          </li>
        ) : null}
        {users?.map((user) => (
          <li key={user.id} className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-100">
                  {user.displayName}{' '}
                  <span className="text-slate-500">@{user.username}</span>
                  {user.suspended ? (
                    <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                      Suspended
                    </span>
                  ) : null}
                  {user.suspensionExpired ? (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                      Suspension ended
                    </span>
                  ) : null}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {user.plan} plan · joined {new Date(user.createdAt).toLocaleDateString()} ·{' '}
                  {user.guilds} server(s) · {user.owned} owned · {user.messages} message(s)
                </p>
                {user.suspended ? (
                  <p className="mt-1 text-xs text-rose-200">
                    {untilText(user)}
                    {user.suspensionReason ? ` · ${user.suspensionReason}` : ''}
                  </p>
                ) : null}
                {!user.suspended && user.suspensionExpired && user.suspensionReason ? (
                  <p className="mt-1 text-xs text-amber-200/80">Last reason: {user.suspensionReason}</p>
                ) : null}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {user.suspended || user.suspensionExpired ? (
                  <button
                    type="button"
                    disabled={busy === user.id}
                    onClick={() => void unsuspend(user)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-tide-500/40 px-2 py-1 text-[11px] text-tide-200 transition hover:border-tide-400 hover:text-tide-100 disabled:opacity-50"
                  >
                    <UserCheck size={12} /> {busy === user.id ? 'Clearing…' : 'Clear suspension'}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy === user.id}
                    onClick={() => {
                      setOpenId(openId === user.id ? null : user.id);
                      setReason('');
                      setHours('168');
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-2 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-rose-100 disabled:opacity-50"
                  >
                    <ShieldAlert size={12} /> Suspend
                  </button>
                )}
              </div>
            </div>
            {openId === user.id ? (
              <div className="mt-3 space-y-2 rounded-lg border border-rose-500/25 bg-ink-900/50 p-3">
                <label
                  htmlFor={`suspend-reason-${user.id}`}
                  className="block text-[11px] text-slate-400"
                >
                  Reason for suspending @{user.username}
                </label>
                <input
                  id={`suspend-reason-${user.id}`}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  maxLength={500}
                  placeholder="Show this reason when they try to sign in."
                  className="w-full rounded-lg border border-ink-700 bg-ink-900/70 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-tide-500/60"
                />
                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <label
                      htmlFor={`suspend-hours-${user.id}`}
                      className="mb-1 block text-[11px] text-slate-400"
                    >
                      Suspension length for @{user.username}
                    </label>
                    <select
                      id={`suspend-hours-${user.id}`}
                      value={hours}
                      onChange={(event) => setHours(event.target.value)}
                      className="rounded-lg border border-ink-700 bg-ink-900/70 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-tide-500/60"
                    >
                      <option value="24">1 day</option>
                      <option value="168">7 days</option>
                      <option value="720">30 days</option>
                      <option value="8760">1 year</option>
                      <option value="permanent">Permanent</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    disabled={busy === user.id || reason.trim().length < 3}
                    onClick={() => void suspend(user)}
                    className="rounded-lg border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-medium text-rose-100 transition hover:border-rose-400 disabled:opacity-50"
                  >
                    {busy === user.id ? 'Suspending…' : 'Confirm suspension'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenId(null)}
                    className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-[11px] text-slate-300 transition hover:text-white"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
