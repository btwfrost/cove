import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Bot, CheckCircle2, Copy, ImagePlus, KeyRound, Laptop, LogOut, Mail, Palette, ShieldAlert, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { askNotifyPermission, notifyEnabled, setNotifyEnabled } from '../lib/notify';
import { ACCENTS, applyAccent, closeModal, store, toast, useApp } from '../lib/store';
import type { AccountSession, PresenceStatus, User } from '../lib/types';
import { Avatar, Banner, Button, Field, STATUS_LABEL, StatusDot, inputClass } from './ui';
import { PicturePicker } from './picture';
import { TwoFactorPanel } from './twofactor';
import { LimitsCard } from './limits';
import { VoiceControls } from './voiceControls';
import { MicTest } from './micMeter';
import { PushToggle } from './pushToggle';
import { SoundSettings } from './soundSettings';
import { BlockedPeople } from './blockedPeople';
import { PlanCard } from './support';
import { readAppearance, saveAccountAppearance } from '../lib/appearanceSync';
import {
  THEMES,
  safeBackgroundUrl,
  type Appearance as AppearanceChoice,
} from '../lib/theme';
import { prepareImage } from '../lib/image';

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

// The version comes from package.json at build time.
const LOCAL_VERSION = __COVE_VERSION__;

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
        <nav className="grid shrink-0 grid-cols-2 gap-0.5 border-b border-ink-900 bg-ink-850 p-2 sm:flex sm:w-60 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:p-3">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => changeTab(entry.id)}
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
      // A profile edit returns only the public user. Keep bootstrap-only facts
      // such as joinedAt and hasSentMessage so the checklist does not return.
      user: { ...state.user, ...updated },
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
      applyAccent(updated.accent);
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
      <div className="overflow-hidden rounded-lg border border-ink-700">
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
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition ${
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

/** Theme, background and dim choices. These follow the account on every device. */
function Appearance() {
  const user = useApp((state) => state.user);
  const [choice, setChoice] = useState<AppearanceChoice>(() => {
    const stored = readAppearance();
    if (stored.customUrl) return stored;
    return { ...stored, customUrl: user?.backgroundUrl ?? '' };
  });
  const [link, setLink] = useState(() => readAppearance().customUrl || user?.backgroundUrl || '');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  function save(next: AppearanceChoice, message?: string) {
    setChoice(next);
    setLink(next.customUrl);
    void saveAccountAppearance(next).catch((error) => {
      toast(error instanceof Error ? error.message : 'Could not save your appearance.', 'error');
    });
    if (message) toast(message, 'success');
  }

  function applyUser(updated: User) {
    store.set((state) => ({
      user: state.user ? { ...state.user, ...updated } : state.user,
    }));
  }

  async function upload(file: File | undefined) {
    if (!file || busy) return;
    setBusy(true);
    try {
      const blob = await prepareImage(file, 'background');
      const { media } = await api.uploadImage(blob, 'background');
      const { user: updated } = await api.updateMe({ backgroundMediaId: media.id });
      applyUser(updated);
      save({ ...choice, customUrl: media.url }, 'Background saved to your account.');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not use that picture.', 'error');
    }
    setBusy(false);
    if (fileRef.current) fileRef.current.value = '';
  }

  async function removeBackground() {
    if (busy) return;
    setBusy(true);
    try {
      if (choice.customUrl.startsWith('/api/media/')) {
        const { user: updated } = await api.updateMe({ backgroundMediaId: null });
        applyUser(updated);
      }
      save({ ...choice, customUrl: '' }, 'Background removed.');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not remove that picture.', 'error');
    }
    setBusy(false);
  }

  async function useLink() {
    const clean = safeBackgroundUrl(link);
    if (!clean) {
      toast('Use an https image link, or upload a picture.', 'error');
      return;
    }
    setBusy(true);
    try {
      if (user?.backgroundUrl) {
        const { user: updated } = await api.updateMe({ backgroundMediaId: null });
        applyUser(updated);
      }
      save({ ...choice, customUrl: clean }, 'Background saved to your account.');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not use that link.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
        <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
          <Palette size={15} className="text-tide-300" /> Theme
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
          Each theme changes the background, the glass panels and the borders across the whole
          app: chat, settings, calls and pop-outs. It follows your account on the web, the
          Windows app and a phone.
        </p>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {THEMES.map((theme) => {
            const active = choice.theme === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                aria-pressed={active}
                onClick={() => save({ ...choice, theme: theme.id })}
                className={`theme-card overflow-hidden rounded-lg border text-left ${
                  active ? 'is-active' : ''
                }`}
              >
                <span
                  className="theme-preview block h-20 w-full"
                  style={{ backgroundImage: theme.preview }}
                  aria-hidden="true"
                />
                <span className="block px-3 py-2">
                  <span className="flex items-center justify-between gap-2 text-sm font-medium text-white">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full ring-1 ring-white/25"
                        style={{ backgroundColor: theme.accent }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{theme.label}</span>
                    </span>
                    {active ? <CheckCircle2 size={14} className="theme-check shrink-0" /> : null}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-400">
                    {theme.hint}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
        <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
          <ImagePlus size={15} className="text-tide-300" /> Your own background
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
          Use a wide picture behind the whole app. PNG, JPEG, WebP or GIF. The picture is resized
          before it is uploaded and follows your account.
        </p>

        {choice.customUrl ? (
          <div
            className="mt-3 h-24 w-full rounded-lg border border-ink-600 bg-cover bg-center"
            style={{ backgroundImage: `url("${choice.customUrl}")` }}
            role="img"
            aria-label="Your current background"
          />
        ) : null}

        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white disabled:opacity-50"
          >
            <ImagePlus size={13} /> {busy ? 'Uploading…' : 'Upload a picture'}
          </button>
          {choice.customUrl ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void removeBackground()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
            >
              <Trash2 size={13} /> Remove
            </button>
          ) : null}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => void upload(event.target.files?.[0])}
        />

        <label className="mt-3 block text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Or paste an image link
        </label>
        <div className="mt-1.5 flex flex-wrap gap-2">
          <input
            className={`${inputClass} w-full min-w-0 sm:w-auto sm:flex-1`}
            value={link}
            onChange={(event) => setLink(event.target.value)}
            placeholder="https://example.com/background.jpg"
            inputMode="url"
          />
          <Button
            type="button"
            variant="ghost"
            className="w-full sm:w-auto"
            disabled={busy}
            onClick={() => void useLink()}
          >
            Use link
          </Button>
        </div>

        <label className="mt-4 block text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Dim the picture <span className="normal-case tracking-normal text-slate-500">{choice.dim}%</span>
        </label>
        <input
          type="range"
          min={0}
          max={80}
          step={5}
          value={choice.dim}
          onChange={(event) => {
            const next = { ...choice, dim: Number(event.target.value) };
            save(next);
          }}
          className="mt-1 w-full accent-tide-400"
        />
        <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
          A darker picture keeps messages easy to read.
        </p>
      </section>
    </div>
  );
}

function Account() {
  const user = useApp((state) => state.user)!;
  const themeAccent =
    THEMES.find((theme) => theme.id === readAppearance().theme)?.accent ?? ACCENTS[0];
  const [accent, setAccent] = useState(user.accent ?? themeAccent);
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
      <PlanCard />
      <AccountSecurity />
      <RecoveryCodesPanel />

      <div>
        <p className="mb-2 flex items-baseline justify-between text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Accent colour
          <span className="normal-case tracking-normal text-slate-500">buttons and highlights</span>
        </p>
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
          {ACCENTS.map((value) => (
            <button
              key={value}
              type="button"
              disabled={busy}
              onClick={() => void saveAccent(value)}
              className={`aspect-square w-full rounded-lg transition ${
                accent === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
              }`}
              style={{ background: value }}
              aria-label={`Accent ${value}`}
            />
          ))}
        </div>
        {!user.accent ? (
          <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
            The theme sets this colour until you pick one. Your pick stays when you change theme.
          </p>
        ) : null}
      </div>

      <VoiceControls />
      <MicTest />
      <LimitsCard />
      <UpdateCard />
      <YourDataCard />
    </div>
  );
}

/** A copy of the account, and the one button that removes it. */
function YourDataCard() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (busy) return;
    setBusy(true);
    try {
      await api.deleteAccount(password, word);
      localStorage.clear();
      sessionStorage.clear();
      window.location.assign('/app');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete the account.', 'error');
      setBusy(false);
    }
  }

  return (
    <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Your data</p>
      <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
        Download a copy of your profile, messages and pictures, or delete the account.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={() => window.open('/api/account/export', '_blank', 'noopener')}
        >
          Download a copy
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen((value) => !value)}>
          {open ? 'Keep my account' : 'Delete account'}
        </Button>
      </div>

      {open ? (
        <div className="mt-3 space-y-2 rounded-lg border border-red-400/30 bg-red-500/5 p-3">
          <p className="text-xs leading-relaxed text-slate-400">
            Your messages, pictures and memberships go with the account. A server you own
            must be deleted or handed over first. This cannot be undone.
          </p>
          <Field label="Password">
            <input
              className={inputClass}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              maxLength={200}
            />
          </Field>
          <Field label="Type DELETE to confirm">
            <input
              className={inputClass}
              value={word}
              onChange={(event) => setWord(event.target.value)}
              autoComplete="off"
              maxLength={6}
            />
          </Field>
          <div className="flex justify-end">
            <Button
              type="button"
              disabled={busy || !password || word !== 'DELETE'}
              onClick={() => void remove()}
            >
              {busy ? 'Deleting…' : 'Delete my account'}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function AccountSecurity() {
  const user = useApp((state) => state.user)!;
  const [currentEmail, setCurrentEmail] = useState<string | null>(user.email ?? null);
  const [emailVerified, setEmailVerified] = useState(Boolean(user.emailVerified));
  const [pendingEmail, setPendingEmail] = useState<string | null>(user.pendingEmail ?? null);
  const [newEmail, setNewEmail] = useState(user.email ?? '');
  const [emailPassword, setEmailPassword] = useState('');
  const [emailTwoFactor, setEmailTwoFactor] = useState('');
  const [code, setCode] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);

  function patchUser(updated: User) {
    store.set((state) => ({
      user: state.user ? { ...state.user, ...updated } : state.user,
    }));
  }

  useEffect(() => {
    let alive = true;
    void api
      .me()
      .then(({ user: fresh }) => {
        if (!alive) return;
        patchUser(fresh);
        setCurrentEmail(fresh.email ?? null);
        setEmailVerified(Boolean(fresh.emailVerified));
        setPendingEmail(fresh.pendingEmail ?? null);
        setNewEmail(fresh.pendingEmail ?? fresh.email ?? '');
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  async function saveEmail(event: FormEvent) {
    event.preventDefault();
    if (emailBusy) return;
    setEmailBusy(true);
    setNotice('');
    try {
      const result = await api.changeEmail({
        email: newEmail.trim(),
        password: emailPassword,
        ...(user.twoFactorEnabled ? { code: emailTwoFactor.trim() } : {}),
      });
      setPendingEmail(result.pendingEmail);
      setEmailPassword('');
      setEmailTwoFactor('');
      setCode('');
      setNotice(
        result.debugCode
          ? `Test code: ${result.debugCode}`
          : `A 6-digit code is on its way to ${result.pendingEmail}.`,
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not start the email change.', 'error');
    }
    setEmailBusy(false);
  }

  async function verifyEmail(event: FormEvent) {
    event.preventDefault();
    if (emailBusy) return;
    setEmailBusy(true);
    try {
      const { user: updated } = await api.verifyEmailChange(code.trim());
      patchUser(updated);
      setCurrentEmail(updated.email ?? null);
      setEmailVerified(true);
      setPendingEmail(null);
      setCode('');
      setNotice('');
      toast('Email saved and verified.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That code did not work.', 'error');
    }
    setEmailBusy(false);
  }

  async function resend() {
    if (resendBusy) return;
    setResendBusy(true);
    try {
      const result = await api.resendEmailChange();
      setNotice(
        result.debugCode
          ? `Test code: ${result.debugCode}`
          : `A new code is on its way to ${result.pendingEmail}.`,
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send another code.', 'error');
    }
    setResendBusy(false);
  }

  async function cancelEmail() {
    if (emailBusy) return;
    setEmailBusy(true);
    try {
      await api.cancelEmailChange();
      setPendingEmail(null);
      setCode('');
      setNotice('');
      setNewEmail(currentEmail ?? '');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not cancel the change.', 'error');
    }
    setEmailBusy(false);
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (passwordBusy) return;
    if (newPassword !== confirmPassword) {
      toast('The two new passwords are different.', 'error');
      return;
    }
    setPasswordBusy(true);
    try {
      await api.changePassword({
        currentPassword,
        newPassword,
        ...(user.twoFactorEnabled ? { code: twoFactorCode.trim() } : {}),
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTwoFactorCode('');
      toast('Password changed. Other devices were signed out.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the password.', 'error');
    }
    setPasswordBusy(false);
  }

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Mail size={16} className="text-tide-300" /> Email
        </p>
        {currentEmail ? (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
            {currentEmail}
            {emailVerified ? (
              <span className="inline-flex items-center gap-1 text-tide-300">
                <CheckCircle2 size={12} /> verified
              </span>
            ) : (
              <span className="text-amber-300">not verified</span>
            )}
          </p>
        ) : (
          <p className="mt-1 text-xs text-slate-500">
            Add an email for reset codes, or make account recovery codes below.
          </p>
        )}

        {pendingEmail ? (
          <form onSubmit={verifyEmail} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
            <p className="text-xs leading-relaxed text-slate-400">
              Type the code sent to <span className="text-slate-200">{pendingEmail}</span>.
            </p>
            <Field label="6-digit code">
              <input
                className={inputClass}
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
              />
            </Field>
            {notice ? <p className="text-xs text-tide-200">{notice}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={emailBusy || code.length !== 6}>
                {emailBusy ? 'Checking…' : 'Verify email'}
              </Button>
              <Button type="button" variant="ghost" disabled={resendBusy} onClick={() => void resend()}>
                {resendBusy ? 'Sending…' : 'Send again'}
              </Button>
              <Button type="button" variant="ghost" disabled={emailBusy} onClick={() => void cancelEmail()}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={saveEmail} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
            <Field label={currentEmail ? 'New email' : 'Email'}>
              <input
                className={inputClass}
                type="email"
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                autoComplete="email"
                maxLength={254}
                required
              />
            </Field>
            <Field label="Your password" hint="proves this is really you">
              <input
                className={inputClass}
                type="password"
                value={emailPassword}
                onChange={(event) => setEmailPassword(event.target.value)}
                autoComplete="current-password"
                maxLength={200}
                required
              />
            </Field>
            {user.twoFactorEnabled ? (
              <Field label="Authenticator code" hint="6 digits, or a recovery code">
                <input
                  className={inputClass}
                  value={emailTwoFactor}
                  onChange={(event) => setEmailTwoFactor(event.target.value)}
                  autoComplete="one-time-code"
                  maxLength={32}
                  required
                />
              </Field>
            ) : null}
            {notice ? <p className="text-xs text-tide-200">{notice}</p> : null}
            <div className="flex justify-end">
              <Button
                type="submit"
                disabled={
                  emailBusy ||
                  !newEmail.trim() ||
                  !emailPassword ||
                  (Boolean(user.twoFactorEnabled) && !emailTwoFactor.trim())
                }
              >
                {emailBusy ? 'Sending…' : currentEmail ? 'Change email' : 'Add email'}
              </Button>
            </div>
          </form>
        )}
      </section>

      <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <KeyRound size={16} className="text-tide-300" /> Password
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Changing it signs out every other device. This one stays signed in.
        </p>
        <form onSubmit={savePassword} className="mt-3 space-y-3">
          <Field label="Current password">
            <input
              className={inputClass}
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              autoComplete="current-password"
              maxLength={200}
              required
            />
          </Field>
          <Field label="New password" hint="8 to 200 characters">
            <input
              className={inputClass}
              type="password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              autoComplete="new-password"
              minLength={8}
              maxLength={200}
              required
            />
          </Field>
          <Field label="Repeat new password">
            <input
              className={inputClass}
              type="password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              autoComplete="new-password"
              minLength={8}
              maxLength={200}
              required
            />
          </Field>
          {user.twoFactorEnabled ? (
            <Field label="Authenticator code" hint="6 digits, or a recovery code">
              <input
                className={inputClass}
                value={twoFactorCode}
                onChange={(event) => setTwoFactorCode(event.target.value)}
                autoComplete="one-time-code"
                maxLength={32}
                required
              />
            </Field>
          ) : null}
          <div className="flex justify-end">
            <Button
              type="submit"
              disabled={
                passwordBusy ||
                !currentPassword ||
                newPassword.length < 8 ||
                !confirmPassword ||
                (Boolean(user.twoFactorEnabled) && !twoFactorCode.trim())
              }
            >
              {passwordBusy ? 'Saving…' : 'Change password'}
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}

function RecoveryCodesPanel() {
  const user = useApp((state) => state.user)!;
  const [count, setCount] = useState<number | null>(null);
  const [createdAt, setCreatedAt] = useState<number | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    void api
      .recoveryCodeStatus()
      .then((status) => {
        if (!alive) return;
        setCount(status.count);
        setCreatedAt(status.createdAt);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setCopied(false);
    try {
      const result = await api.createRecoveryCodes({
        password,
        ...(user.twoFactorEnabled ? { code: code.trim() } : {}),
      });
      setCodes(result.codes);
      setCount(result.codes.length);
      setCreatedAt(result.createdAt);
      setPassword('');
      setCode('');
      toast('New recovery codes made. Save them now; they are shown once.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make recovery codes.', 'error');
    }
    setBusy(false);
  }

  async function copyCodes() {
    if (!codes) return;
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
      toast('Recovery codes copied.', 'success');
    } catch {
      toast('Could not copy. Select the codes and copy them by hand.', 'error');
    }
  }

  return (
    <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
      <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
        <ShieldCheck size={16} className="text-tide-300" /> Account recovery codes
      </p>
      <p className="mt-1 text-xs leading-relaxed text-slate-500">
        Use one of these if you forget your password and cannot get an email. Each code works once.
        These are separate from the recovery codes for two-factor sign-in.
      </p>
      <p className="mt-2 text-xs text-slate-400">
        {count === null
          ? 'Checking…'
          : count > 0
            ? `${count} unused ${count === 1 ? 'code' : 'codes'} saved${createdAt ? ` since ${new Date(createdAt).toLocaleDateString()}` : ''}.`
            : 'No recovery codes saved yet.'}
      </p>

      {count === 0 ? (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2.5">
          <ShieldAlert size={15} className="mt-0.5 shrink-0 text-amber-300" />
          <div>
            <p className="text-xs font-medium text-amber-100">You have no recovery codes</p>
            <p className="mt-0.5 text-xs leading-relaxed text-amber-200/80">
              If you forget your password and cannot get email, you could lose access. Make a set now
              and keep it somewhere safe.
            </p>
            <button
              type="button"
              onClick={() => passwordRef.current?.focus()}
              className="mt-1.5 text-xs font-semibold text-amber-200 underline decoration-amber-400/40 underline-offset-2 hover:text-amber-100"
            >
              Make codes now
            </button>
          </div>
        </div>
      ) : null}

      {codes ? (
        <div className="mt-3 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3">
          <p className="text-xs font-medium text-amber-200">
            Save these now. They will not be shown again. Making a new set replaces them all.
          </p>
          <ol className="mt-2 grid grid-cols-1 gap-1 font-mono text-sm text-amber-100 sm:grid-cols-2">
            {codes.map((item) => (
              <li key={item} className="rounded-md bg-ink-900/40 px-2 py-1 tracking-wider">
                {item}
              </li>
            ))}
          </ol>
          <Button type="button" variant="ghost" className="mt-2" onClick={() => void copyCodes()}>
            {copied ? <CheckCircle2 size={14} /> : <Copy size={14} />}
            {copied ? 'Copied' : 'Copy all codes'}
          </Button>
        </div>
      ) : null}

      <form onSubmit={create} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
        <Field label="Current password" hint="proves this is really you">
          <input
            ref={passwordRef}
            className={inputClass}
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            maxLength={200}
            required
          />
        </Field>
        {user.twoFactorEnabled ? (
          <Field label="Authenticator code" hint="6 digits, or a recovery code">
            <input
              className={inputClass}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="one-time-code"
              maxLength={32}
              required
            />
          </Field>
        ) : null}
        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={busy || !password || (Boolean(user.twoFactorEnabled) && !code.trim())}
          >
            {busy ? 'Making…' : count && count > 0 ? 'Replace codes' : 'Create codes'}
          </Button>
        </div>
      </form>
    </section>
  );
}

function Notifications() {
  const [noticesOn, setNoticesOn] = useState(() => notifyEnabled());

  return (
    <div className="space-y-4">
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
        className="flex w-full items-center justify-between rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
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
      <SoundSettings />
    </div>
  );
}

function Privacy() {
  return (
    <div className="space-y-4">
      <BlockedPeople />
      <div className="flex items-start gap-3 rounded-lg border border-ink-700 bg-ink-900/50 p-3">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-tide-300" />
        <div>
          <p className="text-sm font-medium text-slate-200">How your account is kept safe</p>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed text-slate-500">
            <li>Your password is stored as a bcrypt hash. Nobody can read it back.</li>
            <li>The session cookie is HttpOnly, SameSite=Lax and Secure on https.</li>
            <li>Login is limited per IP, and two-factor stops a stolen password.</li>
            <li>Account recovery codes are hashed, work once, and are replaced as a set.</li>
          </ul>
        </div>
      </div>

      <TwoFactorPanel />

      <SignedInDevices />

      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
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

function SignedInDevices() {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [logins, setLogins] = useState<{ id: string; device: string; at: number }[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  function load() {
    return api
      .sessions()
      .then((result) => {
        setSessions(result.sessions);
        setLogins(result.logins);
      })
      .catch(() => undefined);
  }

  useEffect(() => {
    void load();
  }, []);

  async function signOutOne(session: AccountSession) {
    if (busy) return;
    setBusy(session.id);
    try {
      await api.signOutSession(session.id);
      toast('Device signed out.', 'info');
      await load();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not sign out that device.', 'error');
    }
    setBusy(null);
  }

  async function signOutOthers() {
    if (busy) return;
    if (!window.confirm('Sign out every other device?')) return;
    setBusy('all');
    try {
      const result = await api.signOutOtherSessions();
      toast(
        result.signedOut > 0
          ? `Signed out ${result.signedOut} other ${result.signedOut === 1 ? 'device' : 'devices'}.`
          : 'No other devices were signed in.',
        'info',
      );
      await load();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not sign out the other devices.', 'error');
    }
    setBusy(null);
  }

  const others = (sessions ?? []).filter((session) => !session.current);

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
        <Laptop size={16} className="text-tide-300" /> Signed-in devices
      </p>
      <p className="mt-0.5 text-xs text-slate-500">
        Devices with an open Cove session. Sign out any device you do not use.
      </p>
      {sessions === null ? (
        <p className="mt-2 text-xs text-slate-500">Loading devices…</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {sessions.map((session) => (
            <li
              key={session.id}
              className="flex flex-wrap items-center gap-2 rounded-md border border-ink-700 bg-ink-900/60 px-2.5 py-2"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-slate-200">
                  {session.device}
                  {session.current ? (
                    <span className="ml-2 rounded bg-tide-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-tide-200">
                      This device
                    </span>
                  ) : null}
                </p>
                <p className="truncate text-[11px] text-slate-500">
                  Signed in {new Date(session.createdAt).toLocaleString()} · Last active{' '}
                  {new Date(session.lastSeenAt).toLocaleString()}
                </p>
              </div>
              {!session.current ? (
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void signOutOne(session)}
                  className="rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                >
                  Sign out
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 ? (
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => void signOutOthers()}
          className="mt-2 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
        >
          Sign out all other devices
        </button>
      ) : null}
      {logins.length > 0 ? (
        <div className="mt-3 border-t border-ink-700 pt-2">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
            Recent sign-ins
          </p>
          <ul className="mt-1 space-y-0.5 text-[11px] text-slate-400">
            {logins.slice(0, 5).map((login) => (
              <li key={login.id} className="truncate">
                {login.device} · {new Date(login.at).toLocaleString()}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function Developer() {
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Bot size={17} className="text-tide-300" /> Bot dashboard
        </p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Make a bot, give it a token, and add it to a server. A bot can read and send messages
          with the same permissions as a person.
        </p>
        <Button
          type="button"
          className="mt-3"
          onClick={() => {
            window.location.href = '/bots';
          }}
        >
          Open bot dashboard
        </Button>
      </div>

      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-medium text-slate-200">Bots in a server</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Ask a server owner or admin to add your bot from the bot dashboard. Bots show a BOT tag,
          and people can @ mention them in channels and threads.
        </p>
      </div>
    </div>
  );
}

function Legal() {
  const isOperator = useApp((state) => state.user?.isOperator);
  const supportEmail = useApp((state) => state.supportEmail);

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
          <Sparkles size={15} className="text-tide-300" /> Cove {LOCAL_VERSION}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          This instance is run by its operator. The code is open source under the MIT licence.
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

      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-medium text-slate-200">Where your data is</p>
        <ul className="mt-1 space-y-1 text-xs leading-relaxed text-slate-500">
          <li>Account, messages and pictures: the database chosen by this instance's operator.</li>
          <li>The app server: the host and regions shown on the status page.</li>
          <li>Pictures are served from the same place as the site, behind a random link.</li>
          <li>Voice audio is never stored; it goes browser to browser.</li>
        </ul>
        <p className="mt-2 text-xs text-slate-500">
          To export or delete everything, use the{' '}
          <a href="/contact" className="text-slate-300 hover:text-white">
            contact page
          </a>{' '}
          or write to {supportEmail}.
        </p>
      </div>

      <UpdateCard />
    </div>
  );
}

function UpdateCard() {
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Cove {LOCAL_VERSION}</p>
      <p className="mt-0.5 text-xs text-slate-500">
        The page half of Cove updates as soon as the site does. The Windows shell checks on start,
        every hour, and when you choose Check for updates. It downloads a new build in the
        background and asks you to restart.
      </p>
    </div>
  );
}
