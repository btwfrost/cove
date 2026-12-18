import { useEffect, useState, type FormEvent } from 'react';
import { Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import type { AutoModAction, AutoModKind, AutoModRule, Guild } from '../../lib/types';
import { Button, Field, inputClass } from '../ui';

const KINDS: { value: AutoModKind; label: string }[] = [
  { value: 'keyword', label: 'Keyword or phrase' },
  { value: 'invite', label: 'Invite links' },
  { value: 'mentions', label: 'Mass mentions' },
  { value: 'link', label: 'Any link' },
];

const ACTIONS: { value: AutoModAction; label: string }[] = [
  { value: 'block', label: 'Block the message' },
  { value: 'timeout', label: 'Block and time out' },
  { value: 'alert', label: 'Alert in the audit log only' },
];

const TIMEOUTS = [
  { minutes: 60, label: '1 hour' },
  { minutes: 300, label: '5 hours' },
  { minutes: 1440, label: '1 day' },
  { minutes: 10080, label: '1 week' },
];

const KIND_LABEL: Record<AutoModKind, string> = {
  keyword: 'Keyword',
  invite: 'Invite links',
  mentions: 'Mass mentions',
  link: 'Links',
};

const ACTION_LABEL: Record<AutoModAction, string> = {
  alert: 'Audit alert',
  block: 'Block',
  timeout: 'Block + timeout',
};

function ruleSummary(rule: AutoModRule) {
  if (rule.kind === 'keyword') {
    const list = rule.words.slice(0, 3).join(', ');
    return `${rule.words.length} ${rule.words.length === 1 ? 'phrase' : 'phrases'}: ${list}${rule.words.length > 3 ? '…' : ''}`;
  }
  if (rule.kind === 'mentions') return `${rule.threshold} or more mentions in one message`;
  if (rule.kind === 'invite') return 'Server invite links';
  return 'Any web link';
}

/** Rule-based AutoMod: keywords, invite links, mass mentions and links. */
export function AutoMod({ guild }: { guild: Guild }) {
  const [rules, setRules] = useState<AutoModRule[] | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AutoModKind>('keyword');
  const [words, setWords] = useState('');
  const [threshold, setThreshold] = useState(5);
  const [action, setAction] = useState<AutoModAction>('block');
  const [timeoutMinutes, setTimeoutMinutes] = useState(60);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  async function load() {
    setError('');
    try {
      const data = await api.automodRules(guild.id);
      setRules(data.rules);
    } catch (reason) {
      setRules([]);
      setError(reason instanceof Error ? reason.message : 'Could not load AutoMod rules.');
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id]);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setFormError('');
    const cleanName = name.trim();
    if (cleanName.length < 1) {
      setFormError('Give the rule a name.');
      return;
    }
    const wordList = words
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (kind === 'keyword' && wordList.length === 0) {
      setFormError('Add at least one word or phrase.');
      return;
    }
    setSaving(true);
    try {
      const data = await api.createAutomodRule(guild.id, {
        name: cleanName,
        kind,
        ...(kind === 'keyword' ? { words: wordList } : {}),
        ...(kind === 'mentions' ? { threshold } : {}),
        action,
        ...(action === 'timeout' ? { timeoutMinutes } : {}),
      });
      setRules((current) => [...(current ?? []), data.rule]);
      setName('');
      setWords('');
      setThreshold(5);
      toast('AutoMod rule added.', 'success');
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : 'Could not add that rule.');
    }
    setSaving(false);
  }

  async function toggle(rule: AutoModRule) {
    if (busyId) return;
    setBusyId(rule.id);
    setError('');
    try {
      const data = await api.updateAutomodRule(guild.id, rule.id, { enabled: !rule.enabled });
      setRules((current) =>
        (current ?? []).map((entry) => (entry.id === rule.id ? data.rule : entry)),
      );
      toast(data.rule.enabled ? 'Rule turned on.' : 'Rule paused.', 'info');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not change that rule.');
    }
    setBusyId(null);
  }

  async function remove(rule: AutoModRule) {
    if (busyId) return;
    if (!window.confirm(`Delete the AutoMod rule “${rule.name}”?`)) return;
    setBusyId(rule.id);
    setError('');
    try {
      await api.deleteAutomodRule(guild.id, rule.id);
      setRules((current) => (current ?? []).filter((entry) => entry.id !== rule.id));
      toast('AutoMod rule deleted.', 'info');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete that rule.');
    }
    setBusyId(null);
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-200">
            <ShieldAlert size={15} /> AutoMod
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            Rules run before a message is saved in a text channel or forum. Owners, admins,
            moderators with Manage messages, and bots are exempt. Every block and timeout is
            written to the audit log.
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
        <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {error}
        </p>
      ) : null}

      <section className="rounded-lg border border-ink-700 bg-ink-900/40 p-4">
        <h4 className="text-xs font-semibold uppercase tracking-[0.08em] text-slate-400">
          Add a rule
        </h4>
        <form onSubmit={create} className="mt-3 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Rule name">
              <input
                className={inputClass}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Block spoilers"
                maxLength={60}
                required
              />
            </Field>
            <Field label="Rule type">
              <select
                className={inputClass}
                value={kind}
                onChange={(event) => setKind(event.target.value as AutoModKind)}
              >
                {KINDS.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          {kind === 'keyword' ? (
            <Field label="Words or phrases" hint="one per line or comma separated, up to 30">
              <textarea
                className={`${inputClass} min-h-[76px] resize-y`}
                value={words}
                onChange={(event) => setWords(event.target.value)}
                placeholder={'spoiler\nleaked ending'}
                maxLength={1200}
              />
            </Field>
          ) : null}

          {kind === 'mentions' ? (
            <Field label="Mention count" hint="how many @mentions trigger the rule">
              <input
                type="number"
                min={2}
                max={25}
                className={inputClass}
                value={threshold}
                onChange={(event) => setThreshold(Number(event.target.value) || 5)}
              />
            </Field>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Action">
              <select
                className={inputClass}
                value={action}
                onChange={(event) => setAction(event.target.value as AutoModAction)}
              >
                {ACTIONS.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </Field>
            {action === 'timeout' ? (
              <Field label="Timeout length">
                <select
                  className={inputClass}
                  value={timeoutMinutes}
                  onChange={(event) => setTimeoutMinutes(Number(event.target.value))}
                >
                  {TIMEOUTS.map((entry) => (
                    <option key={entry.minutes} value={entry.minutes}>
                      {entry.label}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
          </div>

          {formError ? <p className="text-xs text-rose-300">{formError}</p> : null}
          <div className="flex justify-end">
            <Button type="submit" disabled={saving}>
              <Plus size={14} /> {saving ? 'Adding…' : 'Add rule'}
            </Button>
          </div>
        </form>
      </section>

      {rules === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : rules.length === 0 ? (
        <div className="rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-6 text-center">
          <p className="text-sm text-slate-400">No AutoMod rules yet.</p>
          <p className="mt-1 text-xs text-slate-500">
            Add a rule above to screen keywords, invites, links or mass mentions.
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {rules.map((rule) => (
            <li
              key={rule.id}
              className="flex flex-wrap items-start gap-3 rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate text-sm font-semibold text-slate-100">{rule.name}</p>
                  <span className="rounded bg-ink-750 px-1.5 py-0.5 text-[10px] font-medium text-slate-300">
                    {KIND_LABEL[rule.kind]}
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      rule.action === 'alert'
                        ? 'bg-amber-400/10 text-amber-200'
                        : 'bg-rose-500/15 text-rose-200'
                    }`}
                  >
                    {ACTION_LABEL[rule.action]}
                    {rule.action === 'timeout' && rule.timeoutMinutes
                      ? ` · ${TIMEOUTS.find((t) => t.minutes === rule.timeoutMinutes)?.label ?? `${rule.timeoutMinutes} min`}`
                      : ''}
                  </span>
                </div>
                <p className="mt-1 break-words text-xs text-slate-500">{ruleSummary(rule)}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyId === rule.id}
                  onClick={() => void toggle(rule)}
                  aria-pressed={rule.enabled}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
                    rule.enabled
                      ? 'border-tide-500/40 bg-tide-500/15 text-tide-200'
                      : 'border-ink-600 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {rule.enabled ? 'On' : 'Paused'}
                </button>
                <button
                  type="button"
                  disabled={busyId === rule.id}
                  onClick={() => void remove(rule)}
                  title={`Delete ${rule.name}`}
                  aria-label={`Delete ${rule.name}`}
                  className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
