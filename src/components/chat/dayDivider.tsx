import { dayLabel } from '../../lib/time';

/** Two timestamps on the same calendar day, in the reader's own time zone. */
export function sameDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** The line that says "Today" between two days of messages. */
export function DayDivider({ at }: { at: number }) {
  return (
    <div className="my-4 flex items-center gap-3">
      <div className="h-px flex-1 bg-ink-700" />
      <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
        {dayLabel(at)}
      </span>
      <div className="h-px flex-1 bg-ink-700" />
    </div>
  );
}
