import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useApp } from '../lib/store';

export function Toasts() {
  const toasts = useApp((state) => state.toasts);
  if (!toasts.length) return null;

  return (
    <div className="pointer-events-none fixed left-1/2 top-16 z-[60] flex w-full max-w-sm -translate-x-1/2 flex-col items-center gap-2 px-4">
      {toasts.map((toast) => {
        const Icon =
          toast.tone === 'error' ? AlertTriangle : toast.tone === 'success' ? CheckCircle2 : Info;
        const tone =
          toast.tone === 'error'
            ? 'border-rose-500/40 bg-rose-950/90 text-rose-100'
            : toast.tone === 'success'
              ? 'border-tide-500/40 bg-ink-800/95 text-tide-100'
              : 'border-ink-600 bg-ink-800/95 text-slate-200';
        return (
          <div
            key={toast.id}
            data-toast
            data-tone={toast.tone ?? 'info'}
            className={`pointer-events-auto flex w-full animate-fade-up items-center gap-2.5 rounded-lg border px-4 py-3 text-sm shadow-panel ${tone}`}
          >
            <Icon size={16} className="shrink-0" />
            <span className="leading-snug">{toast.text}</span>
          </div>
        );
      })}
    </div>
  );
}
