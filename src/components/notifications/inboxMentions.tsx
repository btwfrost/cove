import { Bell, Hash, Loader2 } from 'lucide-react';
import type { MentionItem } from '../../lib/types';
import { fullStamp } from '../../lib/time';
import { Avatar, EmptyState } from '../ui';

export function InboxMentions({
  error,
  items,
  onOpen,
}: {
  error: string | null;
  items: MentionItem[] | null;
  onOpen: (item: MentionItem) => void;
}) {
  return error ? (
    <p className="py-6 text-center text-sm text-rose-300">{error}</p>
  ) : items === null ? (
    <p className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
      <Loader2 size={15} className="animate-spin" /> Loading mentions…
    </p>
  ) : items.length === 0 ? (
    <EmptyState
      icon={<Bell size={22} />}
      title="No mentions yet"
      body="When someone types @yourname in a channel you can read, it appears here."
    />
  ) : (
    <ul className="max-h-[58vh] space-y-1 overflow-y-auto pr-1">
      {items.map((item) => (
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
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
