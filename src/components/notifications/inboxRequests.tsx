import { Loader2, UserPlus, X } from 'lucide-react';
import type { FriendLink } from '../../lib/types';
import { fullStamp } from '../../lib/time';
import { Avatar, EmptyState } from '../ui';

export function InboxRequests({
  requests,
  onAnswer,
}: {
  requests: FriendLink[] | null;
  onAnswer: (request: FriendLink, accept: boolean) => void;
}) {
  return requests === null ? (
    <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
      <Loader2 size={15} className="animate-spin" /> Loading requests…
    </p>
  ) : requests.length === 0 ? (
    <EmptyState
      icon={<UserPlus size={22} />}
      title="No friend requests"
      body="When someone asks to be friends, the request waits here."
    />
  ) : (
    <ul className="max-h-[58vh] space-y-1 overflow-y-auto pr-1">
      {requests.map((request) => (
        <li
          key={request.user.id}
          className="flex items-center gap-2.5 rounded-[4px] border border-ink-700 bg-ink-850/60 px-3 py-2.5"
        >
          <Avatar
            name={request.user.displayName}
            color={request.user.avatarColor}
            src={request.user.avatarUrl}
            size={34}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-white">
              {request.user.displayName}
            </p>
            <p className="truncate text-[11px] text-slate-500">
              @{request.user.username} · {fullStamp(request.at)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onAnswer(request, true)}
            title={`Accept ${request.user.displayName}`}
            className="rounded-[4px] bg-tide-400 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-tide-500"
          >
            Accept
          </button>
          <button
            type="button"
            onClick={() => onAnswer(request, false)}
            title="Decline"
            aria-label="Decline"
            className="rounded-[4px] border border-ink-600 p-1.5 text-slate-400 transition hover:text-slate-200"
          >
            <X size={13} />
          </button>
        </li>
      ))}
    </ul>
  );
}
