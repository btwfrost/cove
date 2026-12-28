import { dayLabel } from '../../lib/time';

/** Two timestamps on the same calendar day, in the reader's own time zone. */
export function sameDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** The line that says "Today" between two days of messages. */
export function DayDivider({ at }: { at: number }) {
  return (
    <div data-day-divider className="my-4 flex items-center gap-2">
      <div className="h-px flex-1 bg-[#3f4147]" />
      <span className="text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
        {dayLabel(at)}
      </span>
      <div className="h-px flex-1 bg-[#3f4147]" />
    </div>
  );
}
