import { useEffect, useState } from 'react';
import { toast } from '../../../lib/store';
import type { Guild } from '../../../lib/types';

/** How long this server keeps its messages. Off means for ever. */
export function RetentionRow({ guild, canEdit }: { guild: Guild; canEdit: boolean }) {
  const [days, setDays] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const OPTIONS = [
    { value: 0, label: 'Keep for ever' },
    { value: 30, label: '30 days' },
    { value: 90, label: '90 days' },
    { value: 365, label: 'One year' },
  ];

  useEffect(() => {
    let alive = true;
    fetch(`/api/guilds/${guild.id}/retention`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data) setDays(Number(data.retentionDays ?? 0));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function choose(value: number) {
    setBusy(true);
    const before = days;
    setDays(value);
    try {
      const res = await fetch(`/api/guilds/${guild.id}/retention`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ days: value }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? 'Could not save.');
      }
      toast(value === 0 ? 'Messages are kept for ever.' : `Old messages go after ${value} days.`, 'info');
    } catch (error) {
      setDays(before);
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Old messages</p>
      <p className="mt-0.5 text-xs text-slate-500">
        Messages older than this are deleted. Files stay, text goes.
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            disabled={!canEdit || busy || days === null}
            onClick={() => void choose(option.value)}
            className={`rounded-lg px-2.5 py-1 text-xs transition ${
              days === option.value
                ? 'bg-tide-400 font-semibold text-white'
                : 'border border-ink-600 text-slate-300 hover:text-white'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
