import { CheckCheck, Hash } from 'lucide-react';
import type { DmSummary } from '../../lib/types';
import type { UnreadChannelRow } from '../../lib/store';
import { Avatar, EmptyState } from '../ui';
import { dmAvatarMember, dmTitle } from '../dm/shared';

export function InboxUnread({
  unreadChannels,
  unread,
  selfId,
  onOpenChannel,
  onOpenDm,
  onMarkAllRead,
}: {
  unreadChannels: UnreadChannelRow[];
  unread: DmSummary[];
  selfId: string | null;
  onOpenChannel: (guildId: string, channelId: string) => void;
  onOpenDm: (dmId: string) => void;
  onMarkAllRead: () => void;
}) {
  if (unreadChannels.length === 0 && unread.length === 0) {
    return (
      <EmptyState
        icon={<CheckCheck size={22} />}
        title="No unread messages"
        body="Channels and direct messages with something new wait here until you read them."
      />
    );
  }

  return (
    <div className="max-h-[58vh] overflow-y-auto pr-1">
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <p className="text-[11px] text-slate-500">
          {unreadChannels.length + unread.length} with something new
        </p>
        <button
          type="button"
          onClick={onMarkAllRead}
          className="rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-tide-500/50 hover:text-white"
        >
          Mark all read
        </button>
      </div>

      {unreadChannels.length > 0 ? (
        <>
          <p className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-600">
            Channels
          </p>
          <ul className="space-y-1.5">
            {unreadChannels.map((row) => (
              <li key={row.channelId}>
                <button
                  type="button"
                  onClick={() => onOpenChannel(row.guildId, row.channelId)}
                  className="flex w-full items-center gap-2.5 rounded-[4px] border border-tide-500/30 bg-tide-500/5 px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-ink-800 text-slate-400">
                    <Hash size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-white">
                      #{row.channelName}
                    </span>
                    <span className="block truncate text-[11px] text-slate-500">
                      {row.guildName}
                    </span>
                  </span>
                  <span className="rounded-[4px] bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-white">
                    {row.count > 99 ? '99+' : row.count}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {unread.length > 0 ? (
        <>
          <p className="mb-1 mt-3 px-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-600">
            Direct messages
          </p>
          <ul className="space-y-1.5">
            {unread.map((entry) => (
              <li key={entry.dm.id}>
                <button
                  type="button"
                  onClick={() => onOpenDm(entry.dm.id)}
                  className="flex w-full items-center gap-2.5 rounded-[4px] border border-tide-500/30 bg-tide-500/5 px-3 py-2.5 text-left transition hover:border-ink-500 hover:bg-ink-700/50"
                >
                  <Avatar
                    name={dmTitle(entry.dm, selfId)}
                    color={dmAvatarMember(entry.dm, selfId)?.avatarColor ?? '#5865f2'}
                    src={entry.dm.isGroup ? null : dmAvatarMember(entry.dm, selfId)?.avatarUrl}
                    size={34}
                  />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-white">
                    {dmTitle(entry.dm, selfId)}
                  </span>
                  <span className="rounded-[4px] bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-white">
                    {entry.unread > 99 ? '99+' : entry.unread}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
