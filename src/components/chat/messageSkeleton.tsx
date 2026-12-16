/** A calm placeholder for a conversation whose first page is still in the air. */
export function MessageSkeleton() {
  return (
    <div role="status" aria-label="Loading messages" className="animate-pulse space-y-5 px-1 py-3">
      {[0, 1, 2, 3, 4, 5].map((row) => (
        <div key={row} className="flex items-start gap-3">
          <div className="h-9 w-9 shrink-0 rounded-full bg-ink-700" />
          <div className="min-w-0 flex-1 space-y-2 pt-1">
            <div className="h-2.5 w-24 rounded bg-ink-700" />
            <div className={`h-3 rounded bg-ink-750 ${row % 2 ? 'w-2/3' : 'w-5/6'}`} />
            {row % 3 === 0 ? <div className="h-3 w-1/2 rounded bg-ink-750" /> : null}
          </div>
        </div>
      ))}
      <span className="sr-only">Loading messages…</span>
    </div>
  );
}
