import { useEffect, useState } from 'react';
import { Share, Smartphone } from 'lucide-react';

/** Chrome fires this when the page can be installed; it is not in the DOM types. */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

function inDesktopShell(): boolean {
  return /Electron/i.test(navigator.userAgent);
}

function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

function isPhone(): boolean {
  return window.matchMedia('(max-width: 767px)').matches;
}

/** iPhone Safari only: Chrome and Firefox on iOS cannot add to the Home Screen. */
function isIosSafari(): boolean {
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  return (
    ios &&
    /Safari/i.test(navigator.userAgent) &&
    !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(navigator.userAgent)
  );
}

/**
 * A small line for phones: add Cove to the Home Screen. On iPhone this is the
 * only way to get notices, so the words stay short and exact. Hidden inside
 * the desktop app and when the app already runs on its own.
 */
export function InstallCard() {
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null);
  const [visible, setVisible] = useState(false);
  const [ios, setIos] = useState(false);

  useEffect(() => {
    if (inDesktopShell() || isStandalone() || !isPhone()) return;
    setVisible(true);
    setIos(isIosSafari());

    const onPrompt = (event: Event) => {
      event.preventDefault();
      setPromptEvent(event as InstallPromptEvent);
    };
    const onInstalled = () => setVisible(false);

    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  async function install() {
    if (!promptEvent) return;
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice.outcome === 'accepted') setVisible(false);
    setPromptEvent(null);
  }

  if (!visible) return null;

  if (ios) {
    return (
      <p className="mt-2 flex items-start gap-1.5 rounded-lg border border-ink-700/70 bg-ink-900/40 px-2.5 py-2 text-xs leading-relaxed text-slate-500">
        <Share size={13} className="mt-0.5 shrink-0 text-tide-300" />
        <span>
          On iPhone, tap <strong className="font-medium text-slate-300">Share</strong>, then{' '}
          <strong className="font-medium text-slate-300">Add to Home Screen</strong>. Notices
          work only in that app.
        </span>
      </p>
    );
  }

  if (!promptEvent) return null;

  return (
    <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-ink-700/70 bg-ink-900/40 px-2.5 py-2">
      <p className="flex min-w-0 items-center gap-1.5 text-xs text-slate-500">
        <Smartphone size={13} className="shrink-0 text-tide-300" />
        <span>Keep Cove on your Home Screen.</span>
      </p>
      <button
        type="button"
        onClick={() => void install()}
        className="shrink-0 rounded-full bg-tide-400 px-2.5 py-1 text-xs font-semibold text-ink-900 transition hover:bg-tide-300"
      >
        Install app
      </button>
    </div>
  );
}
