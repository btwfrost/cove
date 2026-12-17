import { useRef } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { useDialogFocus } from '../../lib/dialogFocus';
import { store, useApp } from '../../lib/store';
import { MemberSidebar } from '../panels';

/** The member list as a slide-over on phones and tablets below the wide layout. */
export function MemberPanel() {
  const mobile = useApp((state) => state.mobile);
  if (mobile !== 'members') return null;
  return <MemberPanelDialog />;
}

function MemberPanelDialog() {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef, { onEscape: () => store.set({ mobile: 'chat' }) });

  return (
    <>
      <div
        onClick={() => store.set({ mobile: 'chat' })}
        aria-hidden="true"
        className="fixed inset-0 z-30 bg-black/45 backdrop-blur-[1px] xl:hidden"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Members"
        tabIndex={-1}
        className="fixed inset-0 z-40 flex flex-col bg-ink-850 pt-[env(safe-area-inset-top)] md:inset-y-0 md:left-auto md:right-0 md:w-[240px] md:border-l md:border-white/[0.04] md:pt-0 xl:hidden"
      >
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-white/[0.04] px-3 md:h-12">
          <button
            type="button"
            onClick={() => store.set({ mobile: 'chat' })}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-ink-700 hover:text-white md:hidden"
            aria-label="Back"
          >
            <ArrowLeft size={18} />
          </button>
          <span className="flex-1 text-sm font-semibold text-white">Members</span>
          <button
            type="button"
            onClick={() => store.set({ mobile: 'chat' })}
            className="hidden rounded-lg p-1.5 text-slate-400 hover:bg-ink-700 hover:text-white md:block"
            aria-label="Close members"
          >
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <MemberSidebar mobile />
        </div>
      </div>
    </>
  );
}
