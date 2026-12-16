import type { Numbers } from './shared';

const METRIC_LABELS: [string, string][] = [
  ['visit', 'Visits'],
  ['signup', 'Signups'],
  ['active', 'Active'],
  ['join', 'Joins'],
  ['first_message', 'First msg'],
  ['invite', 'Invites'],
];

/**
 * The first-week counters. A day, a number and nothing that names a person.
 * "Active" counts a signed-in account once a day; "Visits" counts a browser
 * once a day from a salted hash that is not stored.
 */
export function NumbersPanel({ numbers, error }: { numbers: Numbers | null; error: string | null }) {
  if (error) {
    return (
      <p className="mt-4 rounded-lg border border-rose-500/40 bg-rose-500/10 p-4 text-sm text-rose-200">
        {error}
      </p>
    );
  }
  if (!numbers) return <p className="mt-4 text-sm text-slate-500">Loading…</p>;

  const counts = new Map(numbers.rows.map((row) => [`${row.day}:${row.name}`, row.count]));
  const rates = numbers.rates ?? [];
  return (
    <div className="mt-4 space-y-3">
      <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
        Counters only: no name, address or message. Use this to see where a new person stops
        between the home page, an account, a server and the first message.
      </p>

      <div className="grid gap-2 sm:grid-cols-3">
        {rates.map((step) => (
          <div key={step.id} className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
              {step.label}
            </p>
            <p className="mt-1 text-2xl font-semibold text-white">
              {step.rate === null ? '—' : `${step.rate}%`}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-400">
              {step.rate === null
                ? 'No data for this step yet.'
                : `${step.numerator} of ${step.denominator} in this period.`}
            </p>
          </div>
        ))}
      </div>
      <p className="text-[11px] leading-relaxed text-slate-500">
        These are event rates, not a person-by-person cohort. A rate can pass 100% when people who
        signed up earlier act in this period.
      </p>
      <div className="overflow-x-auto rounded-lg border border-ink-700">
        <table className="w-full min-w-[640px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-ink-700 bg-ink-850 text-[10px] uppercase tracking-[0.12em] text-slate-500">
              <th className="px-3 py-2 font-semibold">Day (UTC)</th>
              {METRIC_LABELS.map(([, label]) => (
                <th key={label} className="px-3 py-2 font-semibold">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...numbers.days].reverse().map((day) => (
              <tr key={day} className="border-b border-ink-800/60 last:border-0">
                <td className="px-3 py-2 font-mono text-[11px] text-slate-400">{day}</td>
                {METRIC_LABELS.map(([name]) => (
                  <td key={name} className="px-3 py-2 text-slate-200">
                    {counts.get(`${day}:${name}`) ?? 0}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
