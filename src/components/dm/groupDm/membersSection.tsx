import { LogOut } from 'lucide-react';
import { shownPresence } from '../../../lib/presence';
import type { PresenceStatus, User } from '../../../lib/types';
import { openProfile } from '../../userActions';
import { Avatar } from '../../ui';

type MembersSectionProps = {
  members: User[];
  me: User | null;
  presence: Record<string, PresenceStatus>;
  isGroup: boolean;
  busy: string | null;
  onRemovePerson: (person: User) => void;
};

export function MembersSection({
  members,
  me,
  presence,
  isGroup,
  busy,
  onRemovePerson,
}: MembersSectionProps) {
  return (
    <div>
      <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        People in this conversation
      </p>
      <div className="space-y-1">
        {members.map((member) => {
          const self = member.id === me?.id;
          return (
            <div
              key={member.id}
              className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-ink-750/60"
            >
              <button
                type="button"
                onClick={() => openProfile(member)}
                aria-label={`Open ${member.displayName}'s profile`}
                className="flex min-w-0 flex-1 items-center gap-3 rounded text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
              >
                <Avatar
                  name={member.displayName}
                  color={member.avatarColor}
                  size={28}
                  src={member.avatarUrl}
                  status={shownPresence(presence, member, me?.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-100">
                    {member.displayName}
                    {self ? ' (you)' : ''}
                  </span>
                  <span className="block truncate text-[11px] text-slate-500">
                    @{member.username}
                  </span>
                </span>
              </button>
              {isGroup ? (
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => onRemovePerson(member)}
                  aria-label={self ? 'Leave group' : `Remove ${member.displayName}`}
                  title={self ? 'Leave group' : `Remove ${member.displayName}`}
                  className="flex items-center gap-1 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-400 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                >
                  {self ? <LogOut size={12} /> : null}
                  {self ? 'Leave' : 'Remove'}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
