import type { DmNotifyPref } from '../../../lib/types';

type NotifySectionProps = {
  notify: DmNotifyPref;
  onUpdate: (next: DmNotifyPref) => void;
};

export function NotifySection({ notify, onUpdate }: NotifySectionProps) {
  return (
    <div className="space-y-2 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        Notifications
      </p>
      <div className="flex flex-wrap gap-1.5">
        {([
          ['all', 'All messages'],
          ['mentions', 'Mentions only'],
          ['none', 'Muted'],
        ] as const).map(([level, label]) => (
          <button
            key={level}
            type="button"
            aria-pressed={notify.level === level}
            onClick={() => onUpdate({ ...notify, level })}
            className={`rounded-[4px] border px-2.5 py-1 text-[11px] font-medium transition ${
              notify.level === level
                ? 'border-tide-400/70 bg-tide-500/20 text-white'
                : 'border-ink-600 text-slate-300 hover:border-tide-500/50 hover:text-white'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <label className="flex items-center gap-2 text-xs text-slate-300">
        <input
          type="checkbox"
          checked={notify.sound}
          disabled={notify.level === 'none'}
          onChange={(event) => onUpdate({ ...notify, sound: event.target.checked })}
        />
        Play a sound and send phone notices
      </label>
      <p className="text-[11px] text-slate-500">
        Turning this off keeps the group quiet on this account. Mentions only still alerts you
        when someone writes @yourname.
      </p>
    </div>
  );
}
