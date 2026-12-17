import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import type { AuditEntry } from './shared';

const ACTION_LABEL: Record<string, string> = {
  suspend_user: 'Suspended account',
  unsuspend_user: 'Cleared suspension',
  delete_message: 'Deleted channel message',
  delete_dm_message: 'Deleted direct message',
  delete_server: 'Took down server',
  directory_remove: 'Removed server from public list',
  directory_restore: 'Restored server listing',
  report_update: 'Updated report',
  contact_update: 'Updated private message',
};

export function AuditTab() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .operatorAudit()
      .then((data) => {
        if (alive) setEntries(data.entries);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not load the audit log.');
      });
    return () => {
      alive = false;
    };
  }, []);

  if (error) {
    return (
      <p className="mt-4 rounded-lg border border-rose-500/40 bg-rose-500/10 p-4 text-sm text-rose-200">
        {error}
      </p>
    );
  }

  return (
    <div className="mt-4 space-y-3">
      <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
        Every operator safety action is kept here with the time, the operator account and the
        reason. Only the operator can read this log.
      </p>
      <ul className="space-y-2">
        {entries === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
        {entries?.length === 0 ? (
          <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
            No operator actions yet.
          </li>
        ) : null}
        {entries?.map((entry) => (
          <li key={entry.id} className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
              <span className="font-medium text-slate-200">
                {ACTION_LABEL[entry.action] ?? entry.action}
              </span>
              <time dateTime={new Date(entry.createdAt).toISOString()}>
                {new Date(entry.createdAt).toLocaleString()}
              </time>
            </div>
            <p className="mt-1 text-xs text-slate-300">
              {entry.targetName ? <span className="text-slate-100">{entry.targetName}</span> : null}
              {entry.detail ? (
                <span className="text-slate-500">
                  {entry.targetName ? ' · ' : ''}
                  {entry.detail}
                </span>
              ) : null}
            </p>
            {entry.reason ? (
              <p className="mt-1 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs text-slate-300">
                Reason: {entry.reason}
              </p>
            ) : null}
            <p className="mt-1 text-[11px] text-slate-500">By @{entry.actorName}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
