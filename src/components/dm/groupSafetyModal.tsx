import { useEffect, useState } from 'react';
import { Ban, Flag, LogOut, ShieldAlert, UserMinus, UserRound } from 'lucide-react';
import { closeModal, dmById, openModal, store, useApp } from '../../lib/store';
import { lastSeenLabel, shownPresence } from '../../lib/presence';
import { useNow } from '../../lib/useNow';
import type { User } from '../../lib/types';
import { Avatar, Modal, STATUS_LABEL } from '../ui';
import { blockPerson } from '../layout/actions';
import { openProfile } from '../userActions';
import { dmMembersOf, dmTitle, removeGroupMember } from './shared';

const ACTION =
  'inline-flex items-center gap-1 rounded-[4px] border border-ink-600 bg-ink-850 px-2 py-1 text-[11px] text-slate-300 transition hover:border-tide-500/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-50';

/** Safety controls for a group: report it, report or block a member, or leave. */
export function GroupSafetyModal({ dmId }: { dmId: string }) {
  const me = useApp((state) => state.user);
  const dm = useApp((state) => dmById(state, dmId));
  const presence = useApp((state) => state.presence);
  const lastSeenAt = useApp((state) => state.lastSeenAt);
  const stale = useApp((state) => state.presenceStale);
  const serverOffset = useApp((state) => state.serverOffset);
  const now = useNow();
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!dm || !dm.isGroup) closeModal();
  }, [dm]);

  if (!dm || !dm.isGroup) return null;

  const title = dmTitle(dm, me?.id);
  const others = dmMembersOf(dm, me).filter((member) => member.id !== me?.id);

  function reportGroup() {
    openModal({ kind: 'report', target: { dmId, label: 'this group' } });
  }

  function reportMember(member: User) {
    openModal({
      kind: 'report',
      target: { userId: member.id, dmId, label: `@${member.username}` },
    });
  }

  async function block(member: User) {
    if (busy) return;
    setBusy(`block:${member.id}`);
    const ok = await blockPerson(member.id, member.displayName);
    setBusy(null);
    if (ok && !store.get().dms.some((entry) => entry.dm.id === dmId)) closeModal();
  }

  async function removeMember(member: User) {
    if (busy) return;
    if (!window.confirm(`Remove ${member.displayName} from ${title}?`)) return;
    setBusy(`remove:${member.id}`);
    const ok = await removeGroupMember(dmId, member, me?.id);
    setBusy(null);
    if (ok && !store.get().dms.some((entry) => entry.dm.id === dmId)) closeModal();
  }

  async function leave() {
    if (!me || busy) return;
    if (!window.confirm(`Leave ${title}? You will stop getting its messages and calls.`)) return;
    setBusy('leave');
    const ok = await removeGroupMember(dmId, me, me.id);
    setBusy(null);
    if (ok) closeModal();
  }

  return (
    <Modal
      title="Group safety"
      subtitle={`Report or block someone, or leave ${title}. Reports are private.`}
      onClose={closeModal}
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-[11px] leading-relaxed text-slate-400">
          <ShieldAlert size={16} className="mt-0.5 shrink-0 text-rose-300" />
          <p>
            Blocking someone ends your friendship, removes them from groups you share, and stops
            their messages and calls. They are not told who blocked them. Manage blocked people in
            Settings → Privacy.
          </p>
        </div>

        <button
          type="button"
          onClick={reportGroup}
          aria-label="Report this group"
          className="flex w-full items-center gap-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-left transition hover:border-rose-500/60 hover:bg-rose-500/15"
        >
          <Flag size={15} className="shrink-0 text-rose-300" />
          <span className="min-w-0">
            <span className="block text-xs font-medium text-rose-100">Report this group</span>
            <span className="block text-[11px] text-slate-400">
              Tell the operator about abuse in this conversation.
            </span>
          </span>
        </button>

        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            People in this group ({others.length})
          </p>
          {others.length === 0 ? (
            <p className="px-2 py-2 text-xs text-slate-500">No one else is in this group.</p>
          ) : (
            <ul className="space-y-1.5">
              {others.map((member) => {
                const status = shownPresence(presence, member, me?.id);
                const kept = Boolean(stale[member.id]);
                const away = status === 'offline' || status === 'invisible';
                const seen =
                  away || kept ? lastSeenLabel(lastSeenAt[member.id], now + serverOffset) : null;
                return (
                  <li key={member.id} className="rounded-lg border border-ink-700 bg-ink-900/40 p-2.5">
                    <button
                      type="button"
                      onClick={() => openProfile(member)}
                      aria-label={`Open ${member.displayName}'s profile`}
                      className="flex w-full min-w-0 items-center gap-3 rounded text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                    >
                      <Avatar
                        name={member.displayName}
                        color={member.avatarColor}
                        size={32}
                        status={status}
                        muted={kept}
                        src={member.avatarUrl}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-slate-100">
                          {member.displayName}
                        </span>
                        <span className="block truncate text-[11px] text-slate-500">
                          @{member.username} · {STATUS_LABEL[status]}
                          {seen ? ` · ${seen}` : ''}
                        </span>
                      </span>
                    </button>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => openProfile(member)}
                        aria-label={`Profile for ${member.displayName}`}
                        className={ACTION}
                      >
                        <UserRound size={12} /> Profile
                      </button>
                      <button
                        type="button"
                        onClick={() => reportMember(member)}
                        aria-label={`Report ${member.displayName}`}
                        className={ACTION}
                      >
                        <Flag size={12} /> Report
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => void block(member)}
                        aria-label={`Block ${member.displayName}`}
                        className={`${ACTION} border-rose-500/30 text-rose-200 hover:border-rose-500/60 hover:bg-rose-500/10`}
                      >
                        <Ban size={12} /> {busy === `block:${member.id}` ? 'Blocking…' : 'Block'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => void removeMember(member)}
                        aria-label={`Remove ${member.displayName} from group`}
                        className={`${ACTION} border-amber-500/25 text-amber-200 hover:border-amber-500/50 hover:bg-amber-500/10`}
                      >
                        <UserMinus size={12} />{' '}
                        {busy === `remove:${member.id}` ? 'Removing…' : 'Remove'}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-ink-700 pt-3">
          <span className="text-[11px] text-slate-500">
            Remove only takes someone out of this group. Block removes them from all groups you
            share.
          </span>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void leave()}
            aria-label="Leave group"
            className="flex shrink-0 items-center gap-1.5 rounded-[4px] border border-rose-500/30 px-3 py-1.5 text-xs font-medium text-rose-200 transition hover:border-rose-500/60 hover:bg-rose-500/10 disabled:opacity-50"
          >
            <LogOut size={13} /> {busy === 'leave' ? 'Leaving…' : 'Leave group'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
