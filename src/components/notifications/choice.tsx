import { Bell, Check, Loader2 } from 'lucide-react';

export function Choice({
  title,
  detail,
  value,
  busy,
  onChange,
}: {
  title: string;
  detail: string;
  value: 'all' | 'none';
  busy: boolean;
  onChange: (level: 'all' | 'none') => void;
}) {
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/40 p-3">
      <div className="flex items-center gap-2">
        <Bell size={14} className="text-slate-400" />
        <p className="text-sm font-medium text-slate-200">{title}</p>
        {busy ? <Loader2 size={13} className="animate-spin text-slate-500" /> : null}
      </div>
      <p className="mt-1 text-xs text-slate-500">{detail}</p>
      <div className="mt-2.5 flex gap-2">
        {(['all', 'none'] as const).map((level) => (
          <button
            key={level}
            type="button"
            disabled={busy}
            aria-pressed={value === level}
            onClick={() => onChange(level)}
            className={`flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-[4px] border px-3 text-xs font-medium transition ${
              value === level
                ? 'border-tide-500/50 bg-tide-500/10 text-tide-200'
                : 'border-ink-650 text-slate-400 hover:border-ink-500 hover:text-slate-200'
            }`}
          >
            {value === level ? <Check size={13} /> : null}
            {level === 'all' ? 'On' : 'Off'}
          </button>
        ))}
      </div>
    </div>
  );
}
