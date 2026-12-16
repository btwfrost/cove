import { Check, Users } from 'lucide-react';
import type { User } from '../../../lib/types';
import { Avatar, Modal, inputClass } from '../../ui';
import { GROUP_MAX } from './useGroupDm';

type CreateGroupViewProps = {
  name: string;
  onNameChange: (value: string) => void;
  friends: User[];
  me: User | null;
  picked: Set<string>;
  busy: string | null;
  onToggle: (userId: string) => void;
  onCreate: () => void;
  onClose: () => void;
};

export function CreateGroupView({
  name,
  onNameChange,
  friends,
  me,
  picked,
  busy,
  onToggle,
  onCreate,
  onClose,
}: CreateGroupViewProps) {
  return (
    <Modal
      title="New group message"
      subtitle="Pick at least two friends and give the group a name. Only friends can join."
      onClose={onClose}
    >
      <div className="space-y-3">
        <input
          className={inputClass}
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
          placeholder="Group name (optional)"
          aria-label="Group name"
          maxLength={100}
        />
        <div className="max-h-64 space-y-1 overflow-y-auto rounded-lg border border-ink-700 bg-ink-850 p-1">
          {friends.length === 0 ? (
            <p className="px-2 py-3 text-xs text-slate-500">
              Add some friends first, then come back to make a group.
            </p>
          ) : (
            friends
              .filter((friend) => friend.id !== me?.id)
              .map((friend) => {
                const on = picked.has(friend.id);
                const atLimit = picked.size >= GROUP_MAX - 1;
                return (
                  <button
                    key={friend.id}
                    type="button"
                    aria-pressed={on}
                    disabled={!on && atLimit}
                    onClick={() => onToggle(friend.id)}
                    className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-40 ${
                      on ? 'bg-tide-500/15' : 'hover:bg-ink-750'
                    }`}
                  >
                    <Avatar
                      name={friend.displayName}
                      color={friend.avatarColor}
                      size={28}
                      src={friend.avatarUrl}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-slate-100">
                        {friend.displayName}
                      </span>
                      <span className="block truncate text-[11px] text-slate-500">
                        @{friend.username}
                      </span>
                    </span>
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${
                        on
                          ? 'border-tide-400 bg-tide-400 text-white'
                          : 'border-ink-500 text-transparent'
                      }`}
                    >
                      <Check size={13} />
                    </span>
                  </button>
                );
              })
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500">
            {picked.size} selected · up to {GROUP_MAX} people
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-[4px] border border-ink-600 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={Boolean(busy) || picked.size < 2}
              onClick={onCreate}
              className="flex items-center gap-1.5 rounded-[4px] bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Users size={14} /> Create group
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
