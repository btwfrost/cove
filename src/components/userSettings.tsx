import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { closeModal, useApp } from '../lib/store';
import { Profile, Appearance } from './settingsViews/profileAppearance';
import { Account } from './settingsViews/account';
import { Notifications, Privacy } from './settingsViews/notificationsPrivacy';
import { Developer, Legal } from './settingsViews/developerLegal';

type Tab = 'profile' | 'appearance' | 'account' | 'notifications' | 'privacy' | 'developer' | 'legal';

const TABS: { id: Tab; label: string }[] = [
  { id: 'profile', label: 'Profile' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'account', label: 'Account and plans' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'privacy', label: 'Privacy and safety' },
  { id: 'developer', label: 'Developer' },
  { id: 'legal', label: 'Legal and about' },
];

const TAB_SLUGS: Record<Tab, string> = {
  profile: '/settings',
  appearance: '/settings/appearance',
  account: '/settings/account',
  notifications: '/settings/notifications',
  privacy: '/settings/privacy',
  developer: '/settings/developer',
  legal: '/settings/legal',
};

/** The tab a path points at, if it is a settings path. */
function tabFromPath(pathname: string): Tab | null {
  const clean = pathname.replace(/\/+$/, '').toLowerCase();
  for (const [tab, slug] of Object.entries(TAB_SLUGS) as [Tab, string][]) {
    if (clean === slug) return tab;
  }
  return null;
}

export function UserSettings({ initialTab }: { initialTab?: string }) {
  const user = useApp((state) => state.user);
  const [tab, setTab] = useState<Tab>(() => {
    const fromPath = tabFromPath(window.location.pathname);
    if (fromPath) return fromPath;
    const wanted = String(initialTab ?? '').toLowerCase();
    return (Object.keys(TAB_SLUGS) as Tab[]).find((one) => one === wanted) ?? 'profile';
  });

  // The browser Back button moves between tabs while this page is open.
  useEffect(() => {
    const onPop = () => {
      const next = tabFromPath(window.location.pathname);
      if (next) setTab(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  function changeTab(next: Tab) {
    setTab(next);
    window.history.replaceState({}, '', TAB_SLUGS[next]);
  }

  function leave() {
    window.history.replaceState({}, '', '/');
    closeModal();
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') leave();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!user) return null;

  return (
    <div className="settings-pane fixed inset-0 z-50 flex flex-col bg-ink-800 pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-ink-900 bg-ink-800 px-4 sm:px-6">
        <button
          type="button"
          onClick={leave}
          title="Back"
          aria-label="Back to Cove"
          className="rounded p-1.5 text-ink-400 transition hover:bg-ink-700 hover:text-white"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="flex min-w-0 flex-1 items-baseline gap-3">
          <p className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
            User settings
          </p>
          <p className="truncate text-[15px] font-semibold text-white">{user.displayName}</p>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav data-settings-nav className="grid shrink-0 grid-cols-2 gap-0.5 border-b border-ink-900 bg-ink-850 p-2 sm:flex sm:w-60 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:p-3">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => changeTab(entry.id)}
              data-active={tab === entry.id ? 'true' : undefined}
              className={`shrink-0 rounded-[4px] px-2.5 py-1.5 text-left text-[15px] font-medium transition ${
                tab === entry.id
                  ? 'bg-ink-700 text-white'
                  : 'text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]'
              }`}
            >
              {entry.label}
            </button>
          ))}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto bg-ink-800 p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:p-6">
          <div className="mx-auto w-full max-w-3xl">
            {tab === 'profile' ? <Profile /> : null}
            {tab === 'appearance' ? <Appearance /> : null}
            {tab === 'account' ? <Account /> : null}
            {tab === 'notifications' ? <Notifications /> : null}
            {tab === 'privacy' ? <Privacy /> : null}
            {tab === 'developer' ? <Developer /> : null}
            {tab === 'legal' ? <Legal /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
