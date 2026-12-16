import { useEffect, useState } from 'react';
import { Share } from 'lucide-react';

const STORAGE_KEY = 'cove:ios-hint';

/** iPhone Safari only. Chrome and Firefox on iOS cannot add a site to the Home Screen. */
function isIosSafari(): boolean {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(ua);
  const safari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  return ios && safari && !standalone;
}

/**
 * A small card for an iPhone visitor: the installed web app is the only way to
 * get calls and notices there. Dismissing writes one local flag.
 */
export function InstallHint() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY) === '1') return;
    } catch {
      // Private browsing can block storage. Showing the tip is still safe.
    }
    if (isIosSafari()) setVisible(true);
  }, []);

  if (!visible) return null;

  function dismiss() {
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      /* storage can be full or blocked */
    }
    setVisible(false);
  }

  return (
    <div
      role="status"
      aria-label="Add Cove to your Home Screen"
      className="install-hint safe-bottom fixed inset-x-3 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-40 flex items-start gap-2 rounded-lg border border-ink-650 bg-ink-800/95 px-3 py-2.5 text-xs leading-relaxed text-slate-300 shadow-lg backdrop-blur sm:hidden"
    >
      <Share size={15} className="mt-0.5 shrink-0 text-tide-300" />
      <p className="min-w-0 flex-1">
        Add Cove to your Home Screen for calls and notices. Tap{' '}
        <strong className="font-semibold text-white">Share</strong>, then{' '}
        <strong className="font-semibold text-white">Add to Home Screen</strong>.
      </p>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss install hint"
        className="shrink-0 rounded-full px-2 py-1 text-slate-400 transition hover:bg-ink-700 hover:text-white"
      >
        Dismiss
      </button>
    </div>
  );
}
