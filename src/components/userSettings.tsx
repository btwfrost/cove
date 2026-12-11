import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, LogOut, ShieldCheck, Sparkles } from 'lucide-react';
import { api } from '../lib/api';
import { setSoundsEnabled, soundsEnabled } from '../lib/sounds';
import { askNotifyPermission, notifyEnabled, setNotifyEnabled } from '../lib/notify';
import { ACCENTS, applyAccent, closeModal, store, toast, useApp } from '../lib/store';
import type { PresenceStatus } from '../lib/types';
import { Avatar, Banner, Button, Field, STATUS_LABEL, StatusDot, inputClass } from './ui';
import { PicturePicker } from './picture';
import { TwoFactorPanel } from './twofactor';
import { LimitsCard } from './limits';
import { VoiceControls } from './voiceControls';
import { PushToggle } from './pushToggle';

type Tab = 'profile' | 'account' | 'security' | 'legal';

const TABS: { id: Tab; label: string }[] = [
  { id: 'profile', label: 'Profile' },
  { id: 'account', label: 'Account' },
  { id: 'security', label: 'Security' },
  { id: 'legal', label: 'Legal and about' },
];

const LOCAL_VERSION = '1.0.2';

const TAB_SLUGS: Record<Tab, string> = {
  profile: '/settings',
  account: '/settings/account',
  security: '/settings/security',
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
    <div className="fixed inset-0 z-50 flex flex-col bg-ink-900">
      <header className="flex shrink-0 items-center gap-3 border-b border-ink-700 px-4 py-3 sm:px-6">
        <button
          type="button"
          onClick={leave}
          title="Back"
          aria-label="Back to Cove"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-ink-600 text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          <ArrowLeft size={16} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-[0.68rem] font-semibold uppercase tracking-[0.16em] text-slate-500">
            User settings
          </p>
          <p className="truncate font-display text-lg font-semibold text-white">{user.displayName}</p>
        </div>
        <button
          type="button"
          onClick={leave}
          className="rounded-xl border border-ink-600 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          Done
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-ink-800 p-2 sm:w-56 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:border-r sm:p-3">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => changeTab(entry.id)}
              className={`shrink-0 rounded-xl px-3 py-2 text-left text-sm font-medium transition ${
                tab === entry.id
                  ? 'bg-ink-650 text-white'
                  : 'text-slate-400 hover:bg-ink-700 hover:text-slate-200'
              }`}
            >
              {entry.label}
            </button>
          ))}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mx-auto w-full max-w-2xl">
            {tab === 'profile' ? <Profile /> : null}
            {tab === 'account' ? <Account /> : null}
            {tab === 'security' ? <Security /> : null}
            {tab === 'legal' ? <Legal /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function Profile() {
  const user = useApp((state) => state.user)!;
  const [displayName, setDisplayName] = useState(user.displayName);
  const [status, setStatus] = useState<PresenceStatus>(user.status ?? 'online');
  const [bio, setBio] = useState(user.bio ?? '');
  const [busy, setBusy] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(user.avatarUrl ?? null);
  const [bannerUrl, setBannerUrl] = useState<string | null>(user.bannerUrl ?? null);

  function applyUser(updated: typeof user) {
    store.set((state) => ({
      user: updated,
      guilds: state.guilds.map((guild) => ({
        ...guild,
        members: guild.members.map((member) =>
          member.id === updated.id ? { ...member, ...updated } : member,
        ),
      })),
      presence: { ...state.presence, [updated.id]: updated.status },
    }));
  }

  async function savePicture(kind: 'avatar' | 'banner', mediaId: string | null) {
    const { user: updated } = await api.updateMe(
      kind === 'avatar' ? { avatarMediaId: mediaId } : { bannerMediaId: mediaId },
    );
    if (kind === 'avatar') setAvatarUrl(updated.avatarUrl ?? null);
    else setBannerUrl(updated.bannerUrl ?? null);
    applyUser(updated);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { user: updated } = await api.updateMe({
        displayName: displayName.trim(),
        status,
        bio: bio.trim(),
      });
      applyUser(updated);
      applyAccent(updated.accent ?? '#3ee0bb');
      const { send } = await import('../lib/socket');
      send({ type: 'status', status });
      toast('Profile saved.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <form onSubmit={save} className="space-y-4">
      <div className="overflow-hidden rounded-2xl border border-ink-700">
        <Banner src={bannerUrl} color={user.accent ?? user.avatarColor} height={96} />
        <div className="flex items-center gap-3 bg-ink-900/50 px-3 pb-3">
          <div className="-mt-7 rounded-full ring-4 ring-ink-800">
            <Avatar
              name={displayName || user.displayName}
              color={user.avatarColor}
              size={54}
              status={status}
              src={avatarUrl}
            />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-slate-100">
              {displayName || user.displayName}
            </p>
            <p className="truncate text-xs text-slate-500">@{user.username}</p>
          </div>
        </div>
      </div>

      <PicturePicker
        label="Profile picture"
        kind="avatar"
        url={avatarUrl}
        color={user.avatarColor}
        name={displayName || user.displayName}
        onUploaded={(media) => savePicture('avatar', media.id)}
        onClear={() => savePicture('avatar', null)}
      />

      <PicturePicker
        label="Banner"
        hint="A wide picture behind your name. PNG, JPEG, WebP or GIF."
        kind="banner"
        url={bannerUrl}
        color={user.accent ?? user.avatarColor}
        onUploaded={(media) => savePicture('banner', media.id)}
        onClear={() => savePicture('banner', null)}
      />

      <Field label="Display name" hint="2 to 32 characters">
        <input
          className={inputClass}
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          maxLength={32}
          minLength={2}
          required
        />
      </Field>

      <Field label="Status">
        <div className="grid grid-cols-2 gap-2">
          {(['online', 'idle', 'dnd', 'invisible'] as PresenceStatus[]).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setStatus(value)}
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-sm transition ${
                status === value
                  ? 'border-tide-500/60 bg-tide-500/10 text-tide-100'
                  : 'border-ink-600 text-slate-300 hover:border-ink-500'
              }`}
            >
              <StatusDot status={value} ring={false} />
              {STATUS_LABEL[value]}
            </button>
          ))}
        </div>
      </Field>

      <Field label="Bio" hint={`${bio.length} / 190`}>
        <textarea
          className={`${inputClass} min-h-[80px] resize-none`}
          value={bio}
          onChange={(event) => setBio(event.target.value.slice(0, 190))}
          placeholder="A line about you. Friends see it on your profile."
          maxLength={190}
          rows={3}
        />
      </Field>

      <div className="flex justify-end">
        <Button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save profile'}
        </Button>
      </div>
    </form>
  );
}

function Account() {
  const user = useApp((state) => state.user)!;
  const [accent, setAccent] = useState(user.accent ?? ACCENTS[0]);
  const [soundOn, setSoundOn] = useState(soundsEnabled());
  const [noticesOn, setNoticesOn] = useState(notifyEnabled());
  const [busy, setBusy] = useState(false);

  async function saveAccent(value: string) {
    setAccent(value);
    applyAccent(value);
    setBusy(true);
    try {
      await api.updateMe({ accent: value });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the colour.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="mb-2 flex items-baseline justify-between text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Accent colour
          <span className="normal-case tracking-normal text-slate-500">buttons and highlights</span>
        </p>
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
          {ACCENTS.map((value) => (
            <button
              key={value}
              type="button"
              disabled={busy}
              onClick={() => void saveAccent(value)}
              className={`aspect-square w-full rounded-xl transition ${
                accent === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
              }`}
              style={{ background: value }}
              aria-label={`Accent ${value}`}
            />
          ))}
        </div>
      </div>

      <button
        type="button"
        aria-pressed={soundOn}
        onClick={() => {
          const next = !soundOn;
          setSoundsEnabled(next);
          setSoundOn(next);
          toast(next ? 'Sounds on.' : 'Sounds off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-2xl border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Call sounds</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            Join and leave tones in voice, plus new message ticks.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
            soundOn ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
              soundOn ? 'translate-x-[16px]' : 'translate-x-0'
            }`}
          />
        </span>
      </button>

      <button
        type="button"
        aria-pressed={noticesOn}
        onClick={() => {
          const next = !noticesOn;
          setNotifyEnabled(next);
          setNoticesOn(next);
          if (next) askNotifyPermission();
          toast(next ? 'Desktop notices on.' : 'Desktop notices off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-2xl border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Desktop notices</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            A popup for a call, a mention or a new direct message while Cove is behind another window.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
            noticesOn ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
              noticesOn ? 'translate-x-[16px]' : 'translate-x-0'
            }`}
          />
        </span>
      </button>

      <PushToggle />
      <VoiceControls />
      <LimitsCard />
      <UpdateCard />
    </div>
  );
}

function Security() {
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-tide-300" />
        <div>
          <p className="text-sm font-medium text-slate-200">How your account is kept safe</p>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed text-slate-500">
            <li>Your password is stored as a bcrypt hash. Nobody can read it back.</li>
            <li>The session cookie is HttpOnly, SameSite=Lax and Secure on https.</li>
            <li>Login is limited per IP, and two-factor stops a stolen password.</li>
          </ul>
        </div>
      </div>

      <TwoFactorPanel />

      <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
        <p className="text-sm font-medium text-slate-200">Sign out</p>
        <p className="mt-0.5 text-xs text-slate-500">Ends this session on this device.</p>
        <Button
          type="button"
          variant="ghost"
          className="mt-2"
          onClick={() => void api.logout().finally(() => window.location.reload())}
        >
          <LogOut size={15} /> Sign out
        </Button>
      </div>
    </div>
  );
}

function Legal() {
  const isOperator = useApp((state) => state.user?.isOperator);

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
          <Sparkles size={15} className="text-tide-300" /> Cove {LOCAL_VERSION}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          The live instance is run by the project owner. The code is open source under the MIT
          licence.
        </p>
        <div className="mt-3 flex flex-wrap gap-3 text-xs text-slate-400">
          <a href="/rules" className="hover:text-white">
            Community rules
          </a>
          <a href="/terms" className="hover:text-white">
            Terms
          </a>
          <a href="/privacy" className="hover:text-white">
            Privacy
          </a>
          <a href="/contact" className="hover:text-white">
            Contact
          </a>
          <a href="/status" className="hover:text-white">
            Status
          </a>
          {isOperator ? (
            <a href="/admin" className="text-tide-300 hover:text-tide-200">
              Operator inbox
            </a>
          ) : null}
          <a href="https://github.com/btwfrost/cove" className="hover:text-white">
            Source code
          </a>
        </div>
      </div>

      <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-medium text-slate-200">Where your data is</p>
        <ul className="mt-1 space-y-1 text-xs leading-relaxed text-slate-500">
          <li>Account, messages and pictures: Neon Postgres in London (eu-west-2).</li>
          <li>The app server: one Fly machine in London.</li>
          <li>Pictures are served from the same place as the site, behind a random link.</li>
          <li>Voice audio is never stored; it goes browser to browser.</li>
        </ul>
        <p className="mt-2 text-xs text-slate-500">
          To export or delete everything, use the{' '}
          <a href="/contact" className="text-slate-300 hover:text-white">
            contact page
          </a>{' '}
          or write to support@covevoice.com.
        </p>
      </div>

      <UpdateCard />
    </div>
  );
}

function UpdateCard() {
  const [info, setInfo] = useState<{
    version: string | null;
    url?: string;
    installerUrl?: string;
    name?: string;
    notes?: string;
  } | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .updates()
      .then((next) => alive && setInfo(next))
      .catch(() => alive && setInfo({ version: null }));
    return () => {
      alive = false;
    };
  }, []);

  const newer = Boolean(info?.version && info.version !== LOCAL_VERSION);

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-200">Cove {LOCAL_VERSION}</p>
          <p className="mt-0.5 text-xs text-slate-500">
            {info === null
              ? 'Checking for updates…'
              : newer
                ? `Version ${info.version} is ready. You can update now.`
                : info.version
                  ? 'You have the newest version.'
                  : 'Could not reach GitHub just now. Try again later.'}
          </p>
        </div>
        {newer && info?.installerUrl ? (
          <a
            href={info.installerUrl}
            className="shrink-0 rounded-lg bg-tide-400 px-3 py-1.5 text-xs font-semibold text-ink-900 transition hover:bg-tide-300"
          >
            Update
          </a>
        ) : null}
      </div>

      {newer && info?.notes ? (
        <details className="mt-2 text-xs text-slate-400">
          <summary className="cursor-pointer text-slate-300">What is new in {info.version}</summary>
          <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-line leading-relaxed">
            {info.notes.slice(0, 1200)}
          </p>
          {info.url ? (
            <a href={info.url} className="mt-2 inline-block text-tide-300 hover:text-tide-200">
              Full release notes
            </a>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}
