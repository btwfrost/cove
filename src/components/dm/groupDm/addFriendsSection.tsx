import { UserPlus } from 'lucide-react';
import { shownPresence } from '../../../lib/presence';
import type { PresenceStatus, User } from '../../../lib/types';
import { Avatar } from '../../ui';
import { GROUP_MAX } from './useGroupDm';

type AddFriendsSectionProps = {
  isGroup: boolean;
  full: boolean;
  addable: User[];
  presence: Record<string, PresenceStatus>;
  me: User | null;
  busy: string | null;
  onAddPerson: (person: User) => void;
};

export function AddFriendsSection({
  isGroup,
  full,
  addable,
  presence,
  me,
  busy,
  onAddPerson,
}: AddFriendsSectionProps) {
  return (
    <div>
      <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        {isGroup ? 'Invite friends' : 'Add friends'}
      </p>
      <div className="max-h-48 space-y-1 overflow-y-auto">
        {full ? (
          <p className="px-2 py-2 text-xs text-slate-500">
            This group is full. A group holds up to {GROUP_MAX} people.
          </p>
        ) : addable.length === 0 ? (
          <p className="px-2 py-2 text-xs text-slate-500">
            {isGroup
              ? 'No friends are left to invite.'
              : 'No friends are left to add.'}
          </p>
        ) : (
          addable.map((friend) => (
            <div
              key={friend.id}
              className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-ink-750/60"
            >
              <Avatar
                name={friend.displayName}
                color={friend.avatarColor}
                size={28}
                src={friend.avatarUrl}
                status={shownPresence(presence, friend, me?.id)}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-slate-100">
                  {friend.displayName}
                </span>
                <span className="block truncate text-[11px] text-slate-500">
                  @{friend.username}
                </span>
              </span>
              <button
                type="button"
                disabled={Boolean(busy) || full}
                onClick={() => onAddPerson(friend)}
                aria-label={`${isGroup ? 'Invite' : 'Add'} ${friend.displayName}`}
                className="flex items-center gap-1 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:border-tide-500/60 hover:text-white disabled:opacity-50"
              >
                <UserPlus size={12} /> {isGroup ? 'Invite' : 'Add'}
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
