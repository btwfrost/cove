import { useCallback, useEffect, useRef, useState } from 'react';
import { Sticker, Trash2, Upload } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import type { Guild, GuildSticker } from '../../lib/types';
import { Field, inputClass } from '../ui';
import { refreshGuild } from './shared';

const STICKER_NAME = /^[a-z0-9_]{2,24}$/;
const MAX_BYTES = 1024 * 1024;

/** Stickers members can send on their own as a big picture in the chat. */
export function Stickers({ guild }: { guild: Guild }) {
  const [rows, setRows] = useState<GuildSticker[]>(guild.stickers ?? []);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const canEdit = guild.role === 'owner' || guild.role === 'admin';

  const reload = useCallback(async () => {
    try {
      const { stickers } = await api.guildStickers(guild.id);
      setRows(stickers);
    } catch {
      // The list from the guild payload still works if the read fails.
    }
  }, [guild.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function add() {
    if (!canEdit || busy) return;
    if (!file) {
      toast('Pick a sticker picture first.', 'error');
      return;
    }
    if (file.size > MAX_BYTES) {
      toast('Keep a sticker under 1 MB.', 'error');
      return;
    }
    const clean = name.trim().toLowerCase();
    if (!STICKER_NAME.test(clean)) {
      toast('Use 2 to 24 letters, numbers or underscores, like game_night.', 'error');
      return;
    }
    setBusy(true);
    try {
      const { media } = await api.uploadImage(file, 'sticker');
      await api.addGuildSticker(guild.id, {
        name: clean,
        description: description.trim(),
        mediaId: media.id,
      });
      await refreshGuild(guild.id);
      await reload();
      toast(`Sticker ${clean} is ready.`, 'success');
      setName('');
      setDescription('');
      setFile(null);
      if (fileRef.current) fileRef.current.value = '';
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not add that sticker.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string, stickerName: string) {
    if (!canEdit) return;
    if (!window.confirm(`Delete the sticker ${stickerName}? Messages that already sent it keep the picture.`)) {
      return;
    }
    try {
      await api.deleteGuildSticker(guild.id, id);
      await refreshGuild(guild.id);
      await reload();
      toast(`Sticker ${stickerName} was deleted.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete that sticker.', 'error');
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
          <Sticker size={18} /> Stickers
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          Stickers send as a large picture on their own. Members pick them in the message box.
          PNG, JPEG, WebP and GIF work, up to 512 by 512 pixels and 1 MB each.
        </p>
      </div>

      {canEdit ? (
        <div className="space-y-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" hint="shown in the picker">
              <input
                className={inputClass}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={24}
                placeholder="game_night"
              />
            </Field>
            <Field label="Description" hint="optional">
              <input
                className={inputClass}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                maxLength={100}
                placeholder="For Friday nights"
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white"
            >
              <Upload size={13} /> {file ? file.name.slice(0, 24) : 'Pick a picture'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void add()}
              className="rounded-lg bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:opacity-50"
            >
              {busy ? 'Uploading…' : 'Add sticker'}
            </button>
          </div>
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-6 text-center text-sm text-slate-500">
          {canEdit ? 'No stickers yet. Add one above.' : 'No stickers yet.'}
        </p>
      ) : (
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {rows.map((sticker) => (
            <li
              key={sticker.id}
              className="flex flex-col items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-900/40 p-3 text-center"
            >
              <img
                src={sticker.url}
                alt=""
                loading="lazy"
                className="h-20 w-20 object-contain"
              />
              <p className="max-w-full truncate text-xs font-semibold text-slate-200">
                {sticker.name}
              </p>
              {sticker.description ? (
                <p className="max-w-full truncate text-[10px] text-slate-500">
                  {sticker.description}
                </p>
              ) : null}
              <p className="text-[10px] text-slate-500">
                {sticker.uses ? `Sent ${sticker.uses} ${sticker.uses === 1 ? 'time' : 'times'}` : 'Not sent yet'}
              </p>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => void remove(sticker.id, sticker.name)}
                  title={`Delete ${sticker.name}`}
                  aria-label={`Delete ${sticker.name}`}
                  className="mt-1 rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300"
                >
                  <Trash2 size={13} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
