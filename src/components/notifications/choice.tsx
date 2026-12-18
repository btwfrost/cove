import { Bell, Check, Loader2 } from 'lucide-react';

export type NoticeLevel = 'all' | 'mentions' | 'none';

const LEVELS: { value: NoticeLevel; label: string }[] = [
  { value: 'all', label: 'On' },
  { value: 'mentions', label: 'Mentions' },
  { value: 'none', label: 'Off' },
];

export function Choice({
  title,
  detail,
  value,
  busy,
  onChange,
}: {
  title: string;
  detail: string;
  value: NoticeLevel;
  busy: boolean;
  onChange: (level: NoticeLevel) => void;
}) {
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/40 p-3">
      <div className="flex items-center gap-2">
        <Bell size={14} className="text-slate-400" />
        <p className="text-sm font-medium text-slate-200">{title}</p>
        {busy ? <Loader2 size={13} className="animate-spin text-slate-500" /> : null}
      </div>
      <p className="mt-1 text-xs text-slate-500">{detail}</p>
      <div className="mt-2.5 flex gap-1.5">
        {LEVELS.map((level) => (
          <button
            key={level.value}
            type="button"
            disabled={busy}
            aria-pressed={value === level.value}
            onClick={() => onChange(level.value)}
            className={`flex min-h-[36px] flex-1 items-center justify-center gap-1 rounded-[4px] border px-2 text-xs font-medium transition ${
              value === level.value
                ? 'border-tide-500/50 bg-tide-500/10 text-tide-200'
                : 'border-ink-650 text-slate-400 hover:border-ink-500 hover:text-slate-200'
            }`}
          >
            {value === level.value ? <Check size={13} /> : null}
            {level.label}
          </button>
        ))}
      </div>
    </div>
  );
}
