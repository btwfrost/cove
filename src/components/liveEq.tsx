/** Small animated level bars for live call cards. */
export function LiveEq({
  active = true,
  bars = 4,
  tone = 'bg-emerald-300',
  className = '',
}: {
  active?: boolean;
  bars?: number;
  tone?: string;
  className?: string;
}) {
  const heights = [55, 100, 72, 90, 60, 82];
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-3.5 shrink-0 items-end gap-[2px] ${className}`}
    >
      {Array.from({ length: bars }, (_, index) => (
        <span
          key={index}
          className={`w-[2.5px] origin-bottom rounded-full ${tone} ${
            active ? 'animate-eq-bar' : ''
          }`}
          style={{
            height: `${heights[index % heights.length]}%`,
            animationDelay: `${index * 110}ms`,
            animationDuration: `${760 + (index % 3) * 140}ms`,
            opacity: active ? 1 : 0.35,
            transform: active ? undefined : 'scaleY(0.35)',
          }}
        />
      ))}
    </span>
  );
}
