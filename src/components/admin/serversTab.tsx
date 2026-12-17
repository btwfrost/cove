import { useState } from 'react';
import { RotateCcw, Search, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import type { ListedServer, OperatorServer } from './shared';

type ServersTabProps = {
  servers: ListedServer[] | null;
  removing: string | null;
  restoring: string | null;
  onRemoveServer: (server: ListedServer) => void;
  onRestoreServer: (server: ListedServer) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
};

export function ServersTab({
  servers,
  removing,
  restoring,
  onRemoveServer,
  onRestoreServer,
  onNotice,
  onError,
}: ServersTabProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<OperatorServer[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);

  async function search(event: React.FormEvent) {
    event.preventDefault();
    setSearching(true);
    onError('');
    onNotice('');
    try {
      const data = await api.operatorServers(query);
      setResults(data.servers);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not search servers.');
    } finally {
      setSearching(false);
    }
  }

  async function takeDown(server: OperatorServer) {
    if (deleting || reason.trim().length < 3) return;
    setDeleting(server.id);
    onError('');
    onNotice('');
    try {
      await api.deleteOperatorServer(server.id, reason.trim());
      setResults((list) => (list ?? []).filter((one) => one.id !== server.id));
      setOpenId(null);
      setReason('');
      onNotice(`${server.name} was taken down. Its members lost access and its data is removed.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not take down that server.');
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="mt-4 space-y-5">
      <div className="space-y-3">
        <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
          Any server on the public list can be removed here, even when you do not own it. A
          removal holds until you restore it: the owner cannot list the server again in the
          meantime. Both changes appear in that server&apos;s audit log, so its admins can see who
          did it and when.
        </p>
        <ul className="space-y-2">
          {servers === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
          {servers?.length === 0 ? (
            <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
              No server is on the public list, and none is blocked.
            </li>
          ) : null}
          {servers?.map((server) => (
            <li key={server.id} className="rounded-lg border border-ink-700 bg-ink-850 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-100">
                    {server.name}
                    {server.blocked ? (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                        Blocked
                      </span>
                    ) : null}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    by {server.owner.displayName}{' '}
                    <span className="text-slate-500">@{server.owner.username}</span> ·{' '}
                    {server.memberCount} {server.memberCount === 1 ? 'member' : 'members'}
                  </p>
                </div>
                {server.blocked ? (
                  <button
                    type="button"
                    disabled={restoring === server.id}
                    onClick={() => onRestoreServer(server)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-tide-500/40 px-2 py-1 text-[11px] text-tide-200 transition hover:border-tide-400 hover:text-tide-100 disabled:opacity-50"
                  >
                    <RotateCcw size={12} />{' '}
                    {restoring === server.id ? 'Restoring…' : 'Allow to list again'}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={removing === server.id}
                    onClick={() => onRemoveServer(server)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-rose-500/40 px-2 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-rose-100 disabled:opacity-50"
                  >
                    <Trash2 size={12} />{' '}
                    {removing === server.id ? 'Removing…' : 'Remove from list'}
                  </button>
                )}
              </div>
              {server.blurb ? (
                <p className="mt-1.5 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs leading-relaxed text-slate-300">
                  {server.blurb}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-3 border-t border-ink-700 pt-4">
        <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-end gap-2">
          <div className="min-w-[200px] flex-1">
            <label htmlFor="operator-server-search" className="mb-1 block text-xs text-slate-400">
              Find any server to take down
            </label>
            <input
              id="operator-server-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Server name or owner"
              className="w-full rounded-lg border border-ink-700 bg-ink-900/70 px-3 py-2 text-sm text-slate-200 outline-none focus:border-tide-500/60"
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-2 text-sm text-slate-200 transition hover:border-ink-500 hover:text-white disabled:opacity-50"
          >
            <Search size={14} /> {searching ? 'Searching…' : 'Search servers'}
          </button>
        </form>
        <p className="text-xs text-slate-500">
          Taking down a server deletes it for every member. Servers owned by the operator account
          are protected.
        </p>
        <ul className="space-y-2">
          {results === null ? null : results.length === 0 ? (
            <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
              No server matches that search.
            </li>
          ) : (
            results.map((server) => (
              <li key={server.id} className="rounded-lg border border-rose-500/20 bg-ink-850 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-100">
                      {server.name}
                      {!server.removable ? (
                        <span className="rounded bg-tide-500/15 px-1.5 py-0.5 text-[10px] font-medium text-tide-200">
                          Operator server
                        </span>
                      ) : server.listed ? (
                        <span className="rounded bg-ink-900/70 px-1.5 py-0.5 text-[10px] text-slate-300">
                          Public
                        </span>
                      ) : null}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      by {server.owner.displayName}{' '}
                      <span className="text-slate-500">@{server.owner.username}</span> ·{' '}
                      {server.memberCount} {server.memberCount === 1 ? 'member' : 'members'}
                    </p>
                  </div>
                  {server.removable ? (
                    <button
                      type="button"
                      disabled={deleting === server.id}
                      onClick={() => {
                        setOpenId(openId === server.id ? null : server.id);
                        setReason('');
                      }}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-rose-500/40 px-2 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-rose-100 disabled:opacity-50"
                    >
                      <Trash2 size={12} /> Take down server
                    </button>
                  ) : null}
                </div>
                {openId === server.id ? (
                  <div className="mt-3 space-y-2 rounded-lg border border-rose-500/25 bg-ink-900/50 p-3">
                    <label
                      htmlFor={`server-takedown-reason-${server.id}`}
                      className="block text-[11px] text-slate-400"
                    >
                      Reason for taking down {server.name}
                    </label>
                    <input
                      id={`server-takedown-reason-${server.id}`}
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                      maxLength={500}
                      placeholder="Saved in the operator audit log."
                      className="w-full rounded-lg border border-ink-700 bg-ink-900/70 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-tide-500/60"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={deleting === server.id || reason.trim().length < 3}
                        onClick={() => void takeDown(server)}
                        className="rounded-lg border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-medium text-rose-100 transition hover:border-rose-400 disabled:opacity-50"
                      >
                        {deleting === server.id ? 'Taking down…' : 'Confirm takedown'}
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
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
