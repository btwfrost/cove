import { useEffect, useState } from 'react';
import { BarChart3, Check, Clock } from 'lucide-react';
import { votePoll } from '../../lib/chat';
import { useApp } from '../../lib/store';
import type { Message } from '../../lib/types';

function endsLabel(expiresAt: number | null, closed: boolean) {
  if (closed) return 'Poll closed';
  if (!expiresAt) return 'No end time';
  const left = expiresAt - Date.now();
  if (left <= 0) return 'Poll closed';
  const minutes = Math.ceil(left / 60_000);
  if (minutes < 60) return `Ends in ${minutes} min`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `Ends in ${hours} h`;
  return `Ends in ${Math.ceil(hours / 24)} days`;
}

/** A Discord-style poll card: bars, vote counts and one choice per person. */
export function PollCard({ message }: { message: Message }) {
  const poll = message.poll;
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!poll?.expiresAt) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [poll?.expiresAt]);

  if (!poll) return null;
  const myVote = poll.myVote ?? null;
  const closed = Boolean(poll.closed || (poll.expiresAt != null && poll.expiresAt <= Date.now()));

  async function vote(index: number) {
    if (!poll || busy || closed || !currentUserId) return;
    setBusy(true);
    try {
      await votePoll(message.id, index, myVote === index);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-1.5 w-full max-w-[440px] rounded-lg border border-ink-700 bg-ink-850/70 p-3">
      <div className="mb-2 flex items-start gap-2">
        <BarChart3 size={16} className="mt-0.5 shrink-0 text-tide-300" />
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[15px] font-semibold leading-[1.3] text-[#f2f3f5]">
          {poll.question}
        </div>
      </div>
      <div className="space-y-1.5">
        {poll.options.map((option, index) => {
          const mine = myVote === index;
          const percent = poll.totalVotes
            ? Math.round((option.votes / poll.totalVotes) * 100)
            : 0;
          return (
            <button
              key={`${index}-${option.text}`}
              type="button"
              disabled={closed || busy || !currentUserId}
              aria-pressed={mine}
              title={mine ? 'Click to remove your vote' : 'Vote for this answer'}
              onClick={() => void vote(index)}
              className={`relative block w-full overflow-hidden rounded-md border px-2.5 py-2 text-left text-[14px] transition disabled:cursor-default ${
                mine
                  ? 'border-tide-400/70 bg-tide-500/15 text-white'
                  : 'border-ink-700 bg-ink-900/60 text-[#dbdee1] hover:border-ink-500 hover:bg-ink-750'
              }`}
            >
              <span
                className="absolute inset-y-0 left-0 bg-tide-500/20"
                style={{ width: `${percent}%` }}
              />
              <span className="relative z-10 flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{option.text}</span>
                  {mine ? <Check size={14} className="shrink-0 text-tide-200" /> : null}
                </span>
                <span className="shrink-0 text-[12px] tabular-nums text-[#b5bac1]">
                  {option.votes} {option.votes === 1 ? 'vote' : 'votes'} · {percent}%
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-[#949ba4]">
        <span>
          {poll.totalVotes} {poll.totalVotes === 1 ? 'vote' : 'votes'}
        </span>
        <span className="inline-flex items-center gap-1">
          <Clock size={12} /> {endsLabel(poll.expiresAt, closed)}
        </span>
      </div>
    </div>
  );
}
