import { useState, type FormEvent } from 'react';
import { Image as ImageIcon, TriangleAlert, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { DeveloperBot } from './types';

/** Discord-style profile editor for one bot: picture, banner, name and bio. */
export function BotProfileEditor({
  bot,
  onSave,
  onCancel,
}: {
  bot: DeveloperBot;
  onSave: (bot: DeveloperBot) => void;
  onCancel: () => void;
}) {
  const [displayName, setDisplayName] = useState(bot.displayName);
  const [bio, setBio] = useState(bot.bio ?? '');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(bot.avatarUrl);
  const [bannerUrl, setBannerUrl] = useState<string | null>(bot.bannerUrl);
  const [avatarMediaId, setAvatarMediaId] = useState<string | null | undefined>(undefined);
  const [bannerMediaId, setBannerMediaId] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function upload(kind: 'bot-avatar' | 'bot-banner', file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.uploadImage(file, kind);
      if (kind === 'bot-avatar') {
        setAvatarMediaId(result.media.id);
        setAvatarUrl(result.media.url);
      } else {
        setBannerMediaId(result.media.id);
        setBannerUrl(result.media.url);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not upload that picture.');
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api.updateBot(bot.id, {
        displayName: displayName.trim(),
        bio,
        ...(avatarMediaId !== undefined ? { avatarMediaId } : {}),
        ...(bannerMediaId !== undefined ? { bannerMediaId } : {}),
      });
      onSave(result.bot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the bot profile.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="mt-4 overflow-hidden rounded-lg border border-tide-500/30 bg-black/20">
      <div
        className="relative h-24 bg-gradient-to-r from-tide-500/25 via-ink-700 to-tide-400/15"
        style={
          bannerUrl
            ? { backgroundImage: `url(${bannerUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }
            : undefined
        }
      >
        <div className="absolute bottom-3 left-4 flex items-end gap-3">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt=""
              className="h-16 w-16 rounded-full border-4 border-ink-900 object-cover"
            />
          ) : (
            <span
              className="grid h-16 w-16 place-items-center rounded-full border-4 border-ink-900 text-xl font-bold text-white"
              style={{ background: bot.avatarColor }}
            >
              {displayName.slice(0, 1).toUpperCase() || 'B'}
            </span>
          )}
        </div>
      </div>

      <div className="space-y-3 p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5">
            <ImageIcon size={14} /> Change picture
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              onChange={(event) => void upload('bot-avatar', event.target.files?.[0])}
              disabled={busy}
            />
          </label>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5">
            <ImageIcon size={14} /> Change banner
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              onChange={(event) => void upload('bot-banner', event.target.files?.[0])}
              disabled={busy}
            />
          </label>
        </div>
        {(avatarUrl || bannerUrl) && (
          <div className="flex flex-wrap gap-3 text-xs text-slate-400">
            {avatarUrl ? (
              <button
                type="button"
                onClick={() => {
                  setAvatarMediaId(null);
                  setAvatarUrl(null);
                }}
                className="hover:text-red-300"
              >
                Remove picture
              </button>
            ) : null}
            {bannerUrl ? (
              <button
                type="button"
                onClick={() => {
                  setBannerMediaId(null);
                  setBannerUrl(null);
                }}
                className="hover:text-red-300"
              >
                Remove banner
              </button>
            ) : null}
          </div>
        )}

        <label className="block text-xs text-slate-400">
          Display name
          <input
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            maxLength={40}
            className="mt-1 block w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
          />
        </label>
        <label className="block text-xs text-slate-400">
          Bio <span className="text-slate-500">({bio.length}/190)</span>
          <textarea
            value={bio}
            onChange={(event) => setBio(event.target.value.slice(0, 190))}
            rows={3}
            placeholder="What does this bot do?"
            className="mt-1 block w-full resize-y rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
          />
        </label>
        {error ? (
          <p className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" />
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="flex items-center gap-1 rounded-lg border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
          >
            <X size={13} /> Cancel
          </button>
          <button
            disabled={busy || !displayName.trim()}
            className="rounded-[4px] bg-tide-500 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save profile'}
          </button>
        </div>
      </div>
    </form>
  );
}
