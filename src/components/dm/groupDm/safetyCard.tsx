import { Shield } from 'lucide-react';
import { openModal } from '../../../lib/store';

export function GroupSafetyCard({ dmId }: { dmId: string }) {
  return (
    <button
      type="button"
      onClick={() => openModal({ kind: 'group-safety', dmId })}
      className="flex w-full items-start gap-2.5 rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2 text-left transition hover:border-rose-500/40 hover:bg-ink-900/70"
    >
      <Shield size={15} className="mt-0.5 shrink-0 text-rose-300" />
      <span className="min-w-0">
        <span className="block text-xs font-medium text-slate-200">Group safety</span>
        <span className="block text-[11px] text-slate-500">
          Report the group, report or block a member, or leave.
        </span>
      </span>
    </button>
  );
}
