import { useEffect, useState } from 'react';
import { toast } from '../../../lib/store';
import type { Guild } from '../../../lib/types';

/** Only the owner may ask admins to use two-factor sign-in. */
export function TwoFactorRow({ guild, isOwner }: { guild: Guild; isOwner: boolean }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch(`/api/guilds/${guild.id}/admin-2fa`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data) setOn(Boolean(data.requireAdmin2fa));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function choose(value: boolean) {
    setBusy(true);
    const before = on;
    setOn(value);
    try {
      const res = await fetch(`/api/guilds/${guild.id}/admin-2fa`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ require: value }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? 'Could not save.');
      }
      toast(
        value
          ? 'Admins must turn on two-factor before they can remove people or channels.'
          : 'Admins no longer need two-factor.',
        'info',
      );
    } catch (error) {
      setOn(before);
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-200">Require two-factor for admins</p>
          <p className="mt-0.5 text-xs text-slate-500">
            An admin without two-factor sign-in cannot remove members or delete channels. You, the
            owner, can always act.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on === true}
          aria-label="Require two-factor for admins"
          disabled={!isOwner || busy || on === null}
          onClick={() => void choose(!on)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-40 ${
            on ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${
              on ? 'left-[1.375rem]' : 'left-0.5'
            }`}
          />
        </button>
      </div>
      {!isOwner ? (
        <p className="mt-1 text-[11px] text-slate-600">Only the owner can change this.</p>
      ) : null}
    </div>
  );
}
