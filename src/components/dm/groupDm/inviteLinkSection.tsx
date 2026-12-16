import { Copy, Link2, Trash2 } from 'lucide-react';
import type { DmInviteLink } from '../../../lib/types';
import { inputClass } from '../../ui';

type InviteLinkSectionProps = {
  link: DmInviteLink | null;
  busy: string | null;
  onCopy: () => void;
  onMake: () => void;
  onRevoke: () => void;
};

export function InviteLinkSection({
  link,
  busy,
  onCopy,
  onMake,
  onRevoke,
}: InviteLinkSectionProps) {
  return (
    <div className="space-y-2 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        <Link2 size={12} /> Invite link
      </p>
      {link ? (
        <>
          <div className="flex gap-2">
            <input
              readOnly
              aria-label="Group invite link"
              value={`${window.location.origin}${link.path}`}
              className={`${inputClass} text-[11px]`}
              onFocus={(event) => event.target.select()}
            />
            <button
              type="button"
              onClick={onCopy}
              aria-label="Copy invite link"
              className="flex shrink-0 items-center gap-1 rounded-[4px] bg-tide-400 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-tide-500"
            >
              <Copy size={12} /> Copy
            </button>
          </div>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={onRevoke}
            className="flex items-center gap-1 rounded-[4px] border border-ink-600 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
          >
            <Trash2 size={12} /> Revoke link
          </button>
        </>
      ) : (
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={onMake}
          className="flex items-center gap-1.5 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-tide-500/60 hover:text-white disabled:opacity-50"
        >
          <Link2 size={12} /> Create invite link
        </button>
      )}
      <p className="text-[11px] text-slate-500">
        Anyone signed in with this link can join the group until you revoke it.
      </p>
    </div>
  );
}
