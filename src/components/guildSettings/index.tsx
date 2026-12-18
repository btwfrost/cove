import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { closeModal, useApp } from '../../lib/store';
import { Overview } from './overview';
import { Roles } from './roles';
import { Emojis } from './emojis';
import { Stickers } from './stickers';
import { Sounds } from './sounds';
import { OnboardingSettings } from './onboarding';
import { WelcomeSettings } from './welcome';
import { WebhookSettings } from './webhooks';
import { Members } from './members';
import { Invites } from './invites';
import { Bans } from './bans';
import { Audit } from './audit';
import { AutoMod } from './automod';
import { Events } from './events';
import { Danger } from './danger';

type Tab =
  | 'overview'
  | 'roles'
  | 'emoji'
  | 'stickers'
  | 'soundboard'
  | 'onboarding'
  | 'welcome'
  | 'webhooks'
  | 'members'
  | 'events'
  | 'automod'
  | 'bans'
  | 'audit'
  | 'invites'
  | 'danger';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'roles', label: 'Roles' },
  { id: 'emoji', label: 'Emoji' },
  { id: 'stickers', label: 'Stickers' },
  { id: 'soundboard', label: 'Soundboard' },
  { id: 'onboarding', label: 'Onboarding' },
  { id: 'welcome', label: 'Welcome' },
  { id: 'webhooks', label: 'Webhooks' },
  { id: 'members', label: 'Members' },
  { id: 'events', label: 'Events' },
  { id: 'automod', label: 'AutoMod' },
  { id: 'bans', label: 'Bans' },
  { id: 'audit', label: 'Audit log' },
  { id: 'invites', label: 'Invites' },
  { id: 'danger', label: 'Danger zone' },
];

const TAB_SLUGS: Record<Tab, string> = {
  overview: '/settings/server',
  roles: '/settings/server/roles',
  emoji: '/settings/server/emoji',
  stickers: '/settings/server/stickers',
  soundboard: '/settings/server/soundboard',
  onboarding: '/settings/server/onboarding',
  welcome: '/settings/server/welcome',
  webhooks: '/settings/server/webhooks',
  members: '/settings/server/members',
  events: '/settings/server/events',
  automod: '/settings/server/automod',
  bans: '/settings/server/bans',
  audit: '/settings/server/audit',
  invites: '/settings/server/invites',
  danger: '/settings/server/danger',
};

function tabFromPath(pathname: string): Tab | null {
  const clean = pathname.replace(/\/+$/, '').toLowerCase();
  for (const [tab, slug] of Object.entries(TAB_SLUGS) as [Tab, string][]) {
    if (clean === slug) return tab;
  }
  return null;
}

export function GuildSettings({ initialTab }: { initialTab?: string }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const myId = useApp((state) => state.user?.id);
  const [tab, setTab] = useState<Tab>(() => {
    const fromPath = tabFromPath(window.location.pathname);
    if (fromPath) return fromPath;
    const wanted = String(initialTab ?? '').toLowerCase();
    return (Object.keys(TAB_SLUGS) as Tab[]).find((one) => one === wanted) ?? 'overview';
  });

  useEffect(() => {
    const onPop = () => {
      const next = tabFromPath(window.location.pathname);
      if (next) setTab(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // The tab decides the address, so opening Roles from a menu or a profile
  // card leaves a link that a reload brings back to the roles page.
  useEffect(() => {
    const slug = TAB_SLUGS[tab];
    if (window.location.pathname !== slug) window.history.replaceState({}, '', slug);
  }, [tab]);

  function changeTab(next: Tab) {
    setTab(next);
  }

  function leave() {
    window.history.replaceState({}, '', '/');
    closeModal();
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A nested modal handles its own Escape. Closing the whole settings pane
      // here would also throw away the dialog the person is looking at.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      leave();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!guild) return null;
  const permissions = guild.members.find((member) => member.id === myId)?.permissions ?? [];
  const base = guild.role === 'owner' || guild.role === 'admin';
  // A made role may hold either moderation bit without being an admin.
  const canBans = base || permissions.includes('banMembers');
  const tabs = TABS.filter((entry) => {
    if (entry.id === 'bans') return canBans;
    if (entry.id === 'audit' || entry.id === 'automod') return base;
    return true;
  });

  return (
    <div className="settings-pane fixed inset-0 z-50 flex flex-col bg-ink-800 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]">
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
            Server settings
          </p>
          <p className="truncate text-[15px] font-semibold text-white">{guild.name}</p>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-ink-900 bg-ink-850 p-2 sm:w-60 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:p-3">
          {tabs.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => changeTab(entry.id)}
              className={`shrink-0 rounded-[4px] px-2.5 py-1.5 text-left text-[15px] font-medium transition ${
                tab === entry.id
                  ? 'bg-ink-700 text-white'
                  : entry.id === 'danger'
                    ? 'text-[#f23f43] hover:bg-[#da373c] hover:text-white'
                    : 'text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]'
              }`}
            >
              {entry.label}
            </button>
          ))}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto bg-ink-800 p-4 sm:p-6">
          <div className="mx-auto w-full max-w-3xl">
            {tab === 'overview' ? <Overview guild={guild} /> : null}
            {tab === 'roles' ? <Roles guild={guild} /> : null}
            {tab === 'emoji' ? <Emojis guild={guild} /> : null}
            {tab === 'stickers' ? <Stickers guild={guild} /> : null}
            {tab === 'soundboard' ? <Sounds guild={guild} /> : null}
            {tab === 'onboarding' ? <OnboardingSettings guild={guild} /> : null}
            {tab === 'welcome' ? <WelcomeSettings guild={guild} /> : null}
            {tab === 'webhooks' ? <WebhookSettings guild={guild} /> : null}
            {tab === 'members' ? <Members guild={guild} /> : null}
            {tab === 'events' ? <Events guild={guild} /> : null}
            {tab === 'automod' ? <AutoMod guild={guild} /> : null}
            {tab === 'bans' ? <Bans guild={guild} /> : null}
            {tab === 'audit' ? <Audit guild={guild} /> : null}
            {tab === 'invites' ? <Invites guild={guild} /> : null}
            {tab === 'danger' ? <Danger guild={guild} /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
