import { RotateCcw, Trash2 } from 'lucide-react';
import type { ListedServer } from './shared';

type ServersTabProps = {
  servers: ListedServer[] | null;
  removing: string | null;
  restoring: string | null;
  onRemoveServer: (server: ListedServer) => void;
  onRestoreServer: (server: ListedServer) => void;
};

export function ServersTab({
  servers,
  removing,
  restoring,
  onRemoveServer,
  onRestoreServer,
}: ServersTabProps) {
  return (
    <div className="mt-4 space-y-3">
      <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
        Any server on the public list can be removed here, even when you do not own it. A
        removal holds until you restore it: the owner cannot list the server again in the
        meantime. Both changes appear in that server's audit log, so its admins can see who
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
  );
}
