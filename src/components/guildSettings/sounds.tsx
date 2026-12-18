import { useCallback, useEffect, useRef, useState } from 'react';
import { Music, Play, Trash2, Upload } from 'lucide-react';
import { api } from '../../lib/api';
import { playSoundboardSound } from '../../lib/sounds';
import { toast } from '../../lib/store';
import type { Guild, GuildSound } from '../../lib/types';
import { Field, inputClass } from '../ui';
import { refreshGuild } from './shared';

const SOUND_NAME = /^[a-z0-9][a-z0-9 _-]{1,30}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_SECONDS = 10;

/** Reads the clip length in the browser. Unknown or broken files pass to the server. */
async function clipSeconds(file: File): Promise<number> {
  if (typeof Audio === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return 0;
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<number>((resolve) => {
      const audio = new Audio();
      let settled = false;
      const done = (value: number) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(value);
      };
      const timer = window.setTimeout(() => done(0), 3000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : 0);
      audio.onerror = () => done(0);
      audio.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Short clips members can play into a server voice room. */
export function Sounds({ guild }: { guild: Guild }) {
  const [rows, setRows] = useState<GuildSound[]>(guild.sounds ?? []);
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const canEdit = guild.role === 'owner' || guild.role === 'admin';

  const reload = useCallback(async () => {
    try {
      const { sounds } = await api.guildSounds(guild.id);
      setRows(sounds);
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
      toast('Pick a sound file first.', 'error');
      return;
    }
    if (file.size > MAX_BYTES) {
      toast('Keep a sound under 1 MB.', 'error');
      return;
    }
    if ((await clipSeconds(file)) > MAX_SECONDS + 0.1) {
      toast(`Keep sounds to ${MAX_SECONDS} seconds or less.`, 'error');
      return;
    }
    const clean = name.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!SOUND_NAME.test(clean)) {
      toast('Use 2 to 31 letters, numbers, spaces, dashes or underscores.', 'error');
      return;
    }
    setBusy(true);
    try {
      const { media } = await api.uploadImage(file, 'sound');
      await api.addGuildSound(guild.id, { name: clean, mediaId: media.id });
      await refreshGuild(guild.id);
      await reload();
      toast(`Sound ${clean} is ready.`, 'success');
      setName('');
      setFile(null);
      if (fileRef.current) fileRef.current.value = '';
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not add that sound.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string, soundName: string) {
    if (!canEdit) return;
    if (!window.confirm(`Delete the sound ${soundName}?`)) return;
    try {
      await api.deleteGuildSound(guild.id, id);
      await refreshGuild(guild.id);
      await reload();
      toast(`Sound ${soundName} was deleted.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete that sound.', 'error');
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
          <Music size={18} /> Soundboard
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          Short clips anyone in a voice room can play for the room. Up to 10 seconds and
          1 MB each, checked by the server. MP3, OGG, WAV, M4A, WebM and FLAC work.
        </p>
      </div>

      {canEdit ? (
        <div className="space-y-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
          <Field label="Name" hint="shown in the picker">
            <input
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={31}
              placeholder="air horn"
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="audio/mpeg,audio/ogg,audio/wav,audio/mp4,audio/webm,audio/flac,.mp3,.ogg,.wav,.m4a,.webm,.flac"
              className="hidden"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white"
            >
              <Upload size={13} /> {file ? file.name.slice(0, 24) : 'Pick a sound file'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void add()}
              className="rounded-lg bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:opacity-50"
            >
              {busy ? 'Uploading…' : 'Add sound'}
            </button>
          </div>
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-6 text-center text-sm text-slate-500">
          {canEdit ? 'No sounds yet. Add one above.' : 'No sounds yet.'}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((sound) => (
            <li
              key={sound.id}
              className="flex items-center gap-2 rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2"
            >
              <button
                type="button"
                onClick={() => playSoundboardSound(sound.url)}
                title={`Play ${sound.name}`}
                aria-label={`Play ${sound.name}`}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink-700 text-tide-300 transition hover:bg-ink-650"
              >
                <Play size={13} />
              </button>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-slate-200">{sound.name}</p>
                <p className="text-[10px] text-slate-500">
                  {sound.uses ? `Played ${sound.uses} ${sound.uses === 1 ? 'time' : 'times'}` : 'Not played yet'}
                </p>
              </div>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => void remove(sound.id, sound.name)}
                  title={`Delete ${sound.name}`}
                  aria-label={`Delete ${sound.name}`}
                  className="shrink-0 rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300"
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
