import { reactTo } from '../../lib/chat';
import type { Message, ReactionRole } from '../../lib/types';

/** Small badges that show which emoji gives a role in this channel. */
export function ReactionRoleBadges({ roles }: { roles: ReactionRole[] }) {
  if (roles.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {roles.map((entry) => (
        <span
          key={entry.emoji}
          title={`React with ${entry.emoji} to get the ${entry.roleName} role`}
          className="inline-flex items-center gap-1 rounded-md border border-tide-500/30 bg-tide-500/[0.07] px-1.5 py-0.5 text-[10px] text-tide-200"
        >
          <span>{entry.emoji}</span>
          <span className="text-slate-500">gives</span>
          <span className="font-semibold" style={{ color: entry.roleColor }}>
            @{entry.roleName}
          </span>
        </span>
      ))}
    </div>
  );
}

/** Reaction chips under a message. A click adds or removes the user's vote. */
export function MessageReactions({
  message,
  currentUserId,
}: {
  message: Message;
  currentUserId: string | null;
}) {
  const reactions = Object.entries(message.reactions ?? {});
  if (reactions.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {reactions.map(([emoji, users]) => {
        const mine = Boolean(currentUserId && users.includes(currentUserId));
        return (
          <button
            key={emoji}
            type="button"
            onClick={() => void reactTo(message.id, emoji)}
            title={`${users.length} ${users.length === 1 ? 'reaction' : 'reactions'}`}
            className={`flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[13px] font-medium transition ${
              mine
                ? 'border-tide-400 bg-tide-500/20 text-tide-100'
                : 'border-transparent bg-ink-750 text-[#b5bac1] hover:border-ink-600 hover:text-[#dbdee1]'
            }`}
          >
            <span className="text-base leading-5">{emoji}</span>
            <span className="text-xs font-semibold">{users.length}</span>
          </button>
        );
      })}
    </div>
  );
}
