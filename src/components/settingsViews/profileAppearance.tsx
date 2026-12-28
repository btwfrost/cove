import { useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { CheckCircle2, ImagePlus, Palette, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { applyAccent, store, toast, useApp } from '../../lib/store';
import type { PresenceStatus, User } from '../../lib/types';
import { Avatar, Banner, Button, Field, Logo, STATUS_LABEL, StatusDot, inputClass } from '../ui';
import { PicturePicker } from '../picture';
import { readAppearance, saveAccountAppearance } from '../../lib/appearanceSync';
import {
  THEMES,
  iconPalette,
  safeBackgroundUrl,
  type Appearance as AppearanceChoice,
  type IconPalette,
} from '../../lib/theme';
import { prepareImage } from '../../lib/image';

export function Profile() {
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
      const { send } = await import('../../lib/socket');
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
export function Appearance() {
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
          <Palette size={15} className="text-tide-300" /> App and tray icon
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
          Pick the colours of the Cove mark in the app, the browser tab and the Windows tray.
          Match theme follows your theme. It follows your account on the web, the Windows app and
          a phone.
        </p>
        <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6" role="group" aria-label="App and tray icon theme">
          <IconOption
            id="auto"
            label="Match theme"
            palette={iconPalette(choice.theme, null)}
            active={!choice.icon}
            onPick={() => save({ ...choice, icon: null })}
          />
          {THEMES.map((theme) => (
            <IconOption
              key={theme.id}
              id={theme.id}
              label={theme.label}
              palette={theme.icon}
              active={choice.icon === theme.id}
              onPick={() => save({ ...choice, icon: theme.id })}
            />
          ))}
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

function IconOption({
  id,
  label,
  palette,
  active,
  onPick,
}: {
  id: string;
  label: string;
  palette: IconPalette;
  active: boolean;
  onPick: () => void;
}) {
  const vars = {
    '--cove-icon-from': palette.from,
    '--cove-icon-mid': palette.mid,
    '--cove-icon-to': palette.to,
    '--cove-icon-ink': palette.ink,
    '--cove-icon-tick': palette.tick,
  } as CSSProperties;
  return (
    <button
      type="button"
      data-icon-theme={id}
      aria-pressed={active}
      aria-label={`App and tray icon ${label}`}
      onClick={onPick}
      className={`flex min-w-0 flex-col items-center gap-1.5 rounded-lg border px-2 py-2.5 text-[11px] font-medium transition ${
        active
          ? 'border-tide-400 bg-tide-400/10 text-white'
          : 'border-ink-700 bg-ink-900/40 text-slate-300 hover:border-ink-500 hover:text-white'
      }`}
    >
      <span
        className="flex h-10 w-10 items-center justify-center rounded-lg border border-white/10 bg-black/25"
        style={vars}
        aria-hidden="true"
      >
        <Logo size={30} />
      </span>
      <span className="w-full truncate text-center">{label}</span>
    </button>
  );
}
