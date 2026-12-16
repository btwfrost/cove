import { Hash, Loader2, Reply } from 'lucide-react';
import type { ReplyItem } from '../../lib/types';
import { fullStamp } from '../../lib/time';
import { Avatar, EmptyState } from '../ui';

export function InboxReplies({
  replies,
  onOpen,
}: {
  replies: ReplyItem[] | null;
  onOpen: (item: ReplyItem) => void;
}) {
  return replies === null ? (
    <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
      <Loader2 size={15} className="animate-spin" /> Loading replies…
    </p>
  ) : replies.length === 0 ? (
    <EmptyState
      icon={<Reply size={22} />}
      title="No replies yet"
      body="When someone replies to one of your messages, it waits here."
    />
  ) : (
    <ul className="max-h-[58vh] space-y-1 overflow-y-auto pr-1">
      {replies.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            onClick={() => onOpen(item)}
            className={`flex w-full gap-2.5 rounded-[4px] border px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50 ${
              item.readAt ? 'border-ink-700/70 bg-ink-850/60' : 'border-tide-500/30 bg-tide-500/5'
            }`}
          >
            <Avatar
              name={item.author.displayName}
              color={item.author.avatarColor}
              src={item.author.avatarUrl}
              size={34}
            />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="truncate text-sm font-semibold text-white">
                  {item.author.displayName}
                </span>
                <span className="flex items-center gap-0.5 text-[11px] text-slate-500">
                  <Hash size={10} /> {item.channelName}
                </span>
                <span className="text-[11px] text-slate-600">
                  {item.guildName} · {fullStamp(item.createdAt)}
                </span>
              </span>
              <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-slate-300">
                {item.content || 'Sent a file.'}
              </span>
              <span className="mt-0.5 line-clamp-1 block text-[11px] text-slate-500">
                Replying to: {item.parentContent || 'a message'}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
