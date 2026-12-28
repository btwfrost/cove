import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';

/** The build of the page that is open right now, written by scripts/fix-head.mjs. */
const PAGE_BUILD = (() => {
  if (typeof document === 'undefined') return '';
  return document.querySelector('meta[name="cove-build"]')?.getAttribute('content') ?? '';
})();

const CHECK_EVERY_MS = 45_000;

/**
 * Reloads the page from the network. The new app shell has new hashed assets;
 * clearing the private caches and adding a one-off query avoids an old edge or
 * service-worker copy. This is a page restart, not a Windows installer update.
 */
async function restartToNewBuild() {
  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations.map(async (registration) => {
          try {
            await registration.update();
          } catch {
            // The reload below still fetches the new shell from the network.
          }
        }),
      );
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith('cove-')).map((key) => caches.delete(key)),
      );
    }
  } catch {
    // A cache failure must not block the restart.
  }
  const url = new URL(window.location.href);
  url.searchParams.set('_update', String(Date.now()));
  window.location.replace(url.toString());
}

/**
 * A slim bar at the top of the app when a newer web build is live. It polls
 * the update endpoint and never reloads by itself, so a call or a message is
 * not interrupted. Both Windows shells load this same site, so both get it.
 */
export function WebUpdateBar() {
  const [latest, setLatest] = useState('');
  const [dismissed, setDismissed] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!PAGE_BUILD) return;
    let stopped = false;
    let timer = 0;
    const check = async () => {
      if (stopped || document.visibilityState === 'hidden') return;
      try {
        const response = await fetch('/api/update', {
          cache: 'no-store',
          credentials: 'omit',
        });
        if (!response.ok) return;
        const data = (await response.json()) as { webBuild?: string | null };
        if (!stopped && data.webBuild && data.webBuild !== PAGE_BUILD) {
          setLatest(data.webBuild);
        }
      } catch {
        // Offline or a short server restart: try again on the next check.
      }
    };
    const first = window.setTimeout(() => void check(), 2_500);
    timer = window.setInterval(() => void check(), CHECK_EVERY_MS);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      stopped = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  if (!PAGE_BUILD || !latest || latest === dismissed) return null;

  return (
    <div
      data-update-bar
      role="status"
      className="relative z-[80] flex shrink-0 animate-update-in items-center gap-2 border-b border-tide-400/35 bg-ink-850/98 px-3 py-2 text-tide-100 shadow-[0_10px_30px_-18px_rgba(0,0,0,0.9)]"
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[3px] border border-tide-400/40 bg-tide-400/10 text-tide-300">
        <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />
      </span>
      <p className="min-w-0 flex-1 text-center text-xs font-semibold sm:text-left sm:text-[13px]">
        New build ready
        <span className="hidden font-normal text-tide-100/75 sm:inline">
          {' '}
          — restart to load it. No download needed.
        </span>
      </p>
      <button
        type="button"
        data-update-restart
        onClick={() => {
          if (busy) return;
          setBusy(true);
          void restartToNewBuild();
        }}
        disabled={busy}
        className="shrink-0 rounded-[3px] bg-tide-400 px-3 py-1 text-xs font-bold text-[#08111b] transition hover:bg-tide-300 disabled:opacity-70"
      >
        {busy ? 'Restarting…' : 'Restart'}
      </button>
      <button
        type="button"
        aria-label="Later"
        title="Later"
        onClick={() => setDismissed(latest)}
        className="shrink-0 rounded-[3px] p-1 text-tide-100/70 transition hover:bg-white/10 hover:text-white"
      >
        <X size={14} />
      </button>
    </div>
  );
}
