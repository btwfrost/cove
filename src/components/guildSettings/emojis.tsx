import { useRef, useState } from 'react';
import { SmilePlus, Trash2, Upload } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import { EMOJI_NAME, emojiNameFromFile } from '../../lib/emoji';
import type { Guild } from '../../lib/types';
import { refreshGuild } from './shared';

/**
 * The pictures a server lets people type as :name:. The owner and admins add
 * them here; every member can then use the name in a message.
 */
export function Emojis({ guild }: { guild: Guild }) {
  const list = guild.emojis ?? [];
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const canEdit = guild.role === 'owner' || guild.role === 'admin';

  async function add() {
    if (!canEdit || busy) return;
    if (!file) {
      toast('Pick a picture first.', 'error');
      return;
    }
    const clean = name.trim().toLowerCase();
    if (!EMOJI_NAME.test(clean)) {
      toast('Use 2 to 24 letters, numbers or underscores, like party_parrot.', 'error');
      return;
    }
    setBusy(true);
    try {
      const { media } = await api.uploadImage(file, 'emoji');
      await api.addGuildEmoji(guild.id, { name: clean, mediaId: media.id });
      await refreshGuild(guild.id);
      toast(`:${clean}: is ready.`, 'success');
      setName('');
      setFile(null);
      if (inputRef.current) inputRef.current.value = '';
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not add that emoji.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string, emojiName: string) {
    if (!canEdit) return;
    if (!window.confirm(`Delete :${emojiName}:? Messages that already use it keep the text.`)) {
      return;
    }
    try {
      await api.deleteGuildEmoji(guild.id, id);
      await refreshGuild(guild.id);
      toast(`:${emojiName}: was deleted.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete that emoji.', 'error');
    }
  }

  return (
    <section className="space-y-5">
      <div>
        <h2 className="font-display text-lg font-semibold text-white">Custom emoji</h2>
        <p className="mt-1 text-sm leading-relaxed text-slate-400">
          Type a name between two colons in a message, like <code className="rounded bg-ink-700 px-1">:party_parrot:</code>,
          and everyone in the server sees the picture. A server can hold 50.
        </p>
      </div>

      {canEdit ? (
        <div className="rounded-2xl border border-ink-700 bg-ink-850/60 p-4">
          <p className="text-sm font-medium text-slate-200">Add an emoji</p>
          <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
            <label className="block flex-1">
              <span className="mb-1 block text-xs text-slate-400">Name</span>
              <div className="flex items-center rounded-lg border border-ink-600 bg-ink-900 px-2">
                <span className="text-sm text-slate-500">:</span>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="party_parrot"
                  maxLength={24}
                  className="min-w-0 flex-1 bg-transparent px-1 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none"
                />
                <span className="text-sm text-slate-500">:</span>
              </div>
            </label>
            <label className="inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-ink-600 px-3 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white">
              <Upload size={14} />
              {file ? file.name.slice(0, 24) : 'Picture'}
              <input
                ref={inputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="sr-only"
                onChange={(event) => {
                  const picked = event.target.files?.[0] ?? null;
                  setFile(picked);
                  if (picked && !name.trim()) setName(emojiNameFromFile(picked.name));
                }}
              />
            </label>
            <button
              type="button"
              onClick={() => void add()}
              disabled={busy || !file || !name.trim()}
              className="inline-flex min-h-[38px] items-center justify-center gap-2 rounded-xl bg-tide-400 px-4 text-sm font-semibold text-ink-900 transition hover:bg-tide-300 disabled:opacity-50"
            >
              {busy ? 'Adding…' : 'Add'}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-slate-500">
            PNG, JPEG, WebP or GIF, up to 512 KB. A square picture reads best.
          </p>
        </div>
      ) : (
        <p className="rounded-xl border border-ink-700 bg-ink-850/60 px-3 py-2 text-xs text-slate-400">
          Only the owner and admins can add emoji.
        </p>
      )}

      {list.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-ink-700 px-4 py-10 text-center">
          <SmilePlus size={24} className="mx-auto text-slate-600" />
          <p className="mt-3 text-sm font-medium text-slate-300">No custom emoji yet</p>
          <p className="mt-1 text-xs text-slate-500">
            Add a picture to make this server feel like its own place.
          </p>
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {list.map((emoji) => (
            <li
              key={emoji.id}
              className="flex items-center gap-3 rounded-xl border border-ink-700 bg-ink-850/60 p-2.5"
            >
              <img
                src={emoji.url}
                alt=""
                loading="lazy"
                className="h-9 w-9 shrink-0 rounded-lg bg-ink-900 object-contain p-0.5"
              />
              <span className="min-w-0 flex-1 truncate text-sm text-slate-200">
                :{emoji.name}:
              </span>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => void remove(emoji.id, emoji.name)}
                  title={`Delete :${emoji.name}:`}
                  aria-label={`Delete :${emoji.name}:`}
                  className="rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <Trash2 size={14} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
