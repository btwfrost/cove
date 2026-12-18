import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import { fullStamp } from '../../lib/time';
import type { AuditEntry, Guild } from '../../lib/types';

const ACTION_LABEL: Record<string, string> = {
  timeout: 'Timed out a member',
  timeout_clear: 'Ended a timeout',
  ban: 'Banned a member',
  unban: 'Lifted a ban',
  kick: 'Removed a member',
  role_update: 'Changed a base role',
  roles_update: 'Changed made roles',
  transfer: 'Handed over the server',
  channel_create: 'Created a channel',
  channel_delete: 'Deleted a channel',
  role_create: 'Made a role',
  role_edit: 'Changed a role',
  role_delete: 'Deleted a role',
  directory_update: 'Changed the public listing',
  directory_remove: 'Removed from the public directory',
  directory_restore: 'Allowed to be listed again',
  nickname_update: 'Changed a server nickname',
  automod_alert: 'AutoMod alert',
  automod_block: 'AutoMod blocked a message',
  automod_timeout: 'AutoMod timed out a member',
  automod_rule_create: 'Created an AutoMod rule',
  automod_rule_update: 'Changed an AutoMod rule',
  automod_rule_delete: 'Deleted an AutoMod rule',
  event_create: 'Created an event',
  event_update: 'Changed an event',
  event_delete: 'Deleted an event',
  sticker_create: 'Added a sticker',
  sticker_update: 'Changed a sticker',
  sticker_delete: 'Deleted a sticker',
  sound_create: 'Added a sound',
  onboarding_rules: 'Changed the server rules',
  onboarding_questions: 'Changed the join questions',
  onboarding_settings: 'Changed membership screening',
  sound_update: 'Changed a sound',
  sound_delete: 'Deleted a sound',
};

const NOTE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

const PAGE_SIZE = 100;

function noteText(entry: AuditEntry) {
  if (!entry.note) return '';
  const match = /^(owner|admin|member) to (owner|admin|member)$/.exec(entry.note);
  if (match) return `${NOTE_LABEL[match[1]]} to ${NOTE_LABEL[match[2]]}`;
  return entry.note;
}

/** The moderation history for this server, newest first. */
export function Audit({ guild }: { guild: Guild }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState('');
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);

  async function load() {
    setError('');
    setLoading(true);
    try {
      const data = await api.auditLog(guild.id);
      setEntries(data.entries);
      setMore(data.entries.length >= PAGE_SIZE);
    } catch (reason) {
      setEntries([]);
      setMore(false);
      setError(reason instanceof Error ? reason.message : 'Could not load the audit log.');
    }
    setLoading(false);
  }

  async function loadOlder() {
    if (!entries?.length || loading) return;
    setError('');
    setLoading(true);
    try {
      const data = await api.auditLog(guild.id, entries[entries.length - 1].createdAt);
      setEntries((current) => {
        const seen = new Set((current ?? []).map((entry) => entry.id));
        return [...(current ?? []), ...data.entries.filter((entry) => !seen.has(entry.id))];
      });
      setMore(data.entries.length >= PAGE_SIZE);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load older entries.');
    }
    setLoading(false);
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id]);

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-200">Audit log</h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            Who changed roles, timed people out, banned or removed someone, and when. Only admins
            can read this list.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-tide-500/50 hover:text-white disabled:opacity-50"
        >
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {error ? (
        <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {error}
        </p>
      ) : null}

      {entries === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : entries.length === 0 ? (
        <div className="rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-6 text-center">
          <p className="text-sm text-slate-400">Nothing yet.</p>
          <p className="mt-1 text-xs text-slate-500">
            Kicks, bans, timeouts and role changes appear here.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          <ol className="divide-y divide-ink-700/70 rounded-lg border border-ink-700">
            {entries.map((entry) => (
              <li key={entry.id} className="px-3 py-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <p className="text-sm font-medium text-slate-200">
                    {ACTION_LABEL[entry.action] ?? entry.action}
                  </p>
                  <p className="text-[11px] text-slate-500">{fullStamp(entry.createdAt)}</p>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                  <span className="text-slate-300">{entry.actor.name}</span>
                  {entry.target ? (
                    <>
                      {' '}
                      · <span className="text-slate-300">{entry.target.name}</span>
                    </>
                  ) : null}
                  {noteText(entry) ? <> · {noteText(entry)}</> : null}
                </p>
              </li>
            ))}
          </ol>
          {more ? (
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadOlder()}
              className="w-full rounded-lg border border-ink-700 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-tide-500/50 hover:text-white disabled:opacity-50"
            >
              {loading ? 'Loading…' : 'Load older entries'}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
