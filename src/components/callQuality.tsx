import { useCallQuality } from '../lib/callQuality';

const COLOR = {
  checking: 'bg-slate-500',
  good: 'bg-emerald-400',
  fair: 'bg-amber-400',
  poor: 'bg-rose-400',
} as const;

const LABEL = {
  checking: 'Checking',
  good: 'Good',
  fair: 'Fair',
  poor: 'Poor',
} as const;

/**
 * One quiet dot for the real state of the call. The numbers live in the
 * tooltip, so the call bar stays small. Pass a peer for a direct call, or
 * nothing for the worst connection in a room.
 */
export function CallQualityDot({
  peerId,
  className = '',
}: {
  peerId?: string | null;
  className?: string;
}) {
  const quality = useCallQuality(peerId);
  const parts: string[] = [];
  if (quality.rttMs !== null) parts.push(`${Math.round(quality.rttMs)} ms`);
  if (quality.lossPct !== null) parts.push(`${quality.lossPct.toFixed(1)}% loss`);
  if (quality.jitterMs !== null) parts.push(`${Math.round(quality.jitterMs)} ms jitter`);
  const label =
    quality.level === 'checking'
      ? 'Connection: checking'
      : `Connection: ${LABEL[quality.level]}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`inline-block h-2 w-2 shrink-0 rounded-full ${COLOR[quality.level]} ${className}`}
    />
  );
}
