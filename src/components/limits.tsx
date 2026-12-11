import { useEffect, useState } from 'react';

type Window = {
  id: string;
  label: string;
  used: number;
  limit: number;
  period: 'minute' | 'hour' | 'day';
};

type Response = { windows: Window[] };

const PERIOD_LABEL: Record<Window['period'], string> = {
  minute: 'each minute',
  hour: 'each hour',
  day: 'each day',
};

/**
 * How much of each limit this account has used. Reads /api/limits directly so
 * it does not need a method on the shared API client.
 */
export function LimitsCard({ compact = false }: { compact?: boolean }) {
  const [windows, setWindows] = useState<Window[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch('/api/limits', { credentials: 'same-origin' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`limits ${response.status}`);
        return (await response.json()) as Response;
      })
      .then((data) => {
        if (alive && Array.isArray(data.windows)) setWindows(data.windows);
        else if (alive) setFailed(true);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (failed) return null;

  return (
    <div className={`rounded-2xl border border-ink-700 bg-ink-900/50 ${compact ? 'p-2.5' : 'p-3'}`}>
      {compact ? null : (
        <>
          <p className="text-sm font-medium text-slate-200">Your limits</p>
          <p className="mt-0.5 text-xs text-slate-500">This is what keeps the server fair.</p>
        </>
      )}

      {windows === null ? (
        <p className="mt-2 text-xs text-slate-500">Counting…</p>
      ) : (
        <ul className={`space-y-2 ${compact ? 'mt-0' : 'mt-2.5'}`}>
          {windows.map((window) => {
            const ratio = window.limit > 0 ? Math.min(window.used / window.limit, 1) : 0;
            const tone =
              ratio >= 0.9 ? 'bg-rose-400' : ratio >= 0.7 ? 'bg-amber-400' : 'bg-tide-400';
            return (
              <li key={window.id}>
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="truncate text-slate-300">
                    {window.label}
                    {compact ? null : (
                      <span className="text-slate-500"> {PERIOD_LABEL[window.period]}</span>
                    )}
                  </span>
                  <span className="shrink-0 tabular-nums text-slate-400">
                    {window.used} / {window.limit}
                  </span>
                </div>
                <div
                  className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-ink-700"
                  role="meter"
                  aria-valuemin={0}
                  aria-valuemax={window.limit}
                  aria-valuenow={window.used}
                  aria-label={`${window.label}, ${window.used} of ${window.limit}`}
                >
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${tone}`}
                    style={{ width: `${Math.max(ratio * 100, window.used > 0 ? 3 : 0)}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
