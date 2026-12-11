import { useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { StatusDot } from '../ui';

/** The unread badge on the direct-message rail button. */
export function DmRailBadge() {
  const unread = useApp((state) => state.dms.reduce((total, entry) => total + entry.unread, 0));
  if (!unread) return null;
  return (
    <span className="absolute -right-0.5 -top-0.5 min-w-[16px] rounded-full bg-tide-400 px-1 text-center text-[9px] font-bold leading-4 text-ink-900">
      {unread > 9 ? '9+' : unread}
    </span>
  );
}

export function FriendDot({ status }: { status: User['status'] }) {
  return <StatusDot status={status} ring={false} size={8} />;
}
