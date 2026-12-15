import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';

/**
 * The panel that slides in from the right. Pins and saved messages share it,
 * so the edge, the header and the phone safe areas stay the same in both.
 */
export function SidePanel({
  label,
  icon,
  title,
  subtitle,
  onClose,
  toolbar,
  children,
}: {
  label: string;
  icon: ReactNode;
  title: string;
  subtitle: string;
  onClose: () => void;
  /** A row under the header that stays in place while the list scrolls. */
  toolbar?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[70] flex justify-end bg-black/45 backdrop-blur-[1px]"
      onClick={onClose}
      role="presentation"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(event) => event.stopPropagation()}
        className="flex h-full w-full max-w-sm flex-col border-l border-ink-700 bg-ink-850 pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] shadow-panel"
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-ink-700 px-4">
          <span className="text-tide-300">{icon}</span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-white">{title}</h2>
            <p className="text-[11px] text-slate-500">{subtitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${label.toLowerCase()}`}
            className="rounded-[4px] p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            <X size={17} />
          </button>
        </header>
        {toolbar ? <div className="shrink-0 border-b border-ink-700 px-3 py-2">{toolbar}</div> : null}
        <div className="min-h-0 flex-1 overflow-y-auto p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
          {children}
        </div>
      </aside>
    </div>
  );
}
