import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Pencil, SmilePlus, Trash2, Upload, X } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import { EMOJI_NAME, emojiNameFromFile } from '../../lib/emoji';
import type { Guild, GuildEmoji } from '../../lib/types';
import { refreshGuild } from './shared';

/**
 * The pictures a server lets people type as :name:. The owner and admins add
 * them here; every member can then use the name in a message. The order is the
 * order the picker uses, and the count shows how often a name was sent.
 */
export function Emojis({ guild }: { guild: Guild }) {
  const [rows, setRows] = useState<GuildEmoji[]>(guild.emojis ?? []);
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const canEdit = guild.role === 'owner' || guild.role === 'admin';

  const reload = useCallback(async () => {
    try {
      const { emojis } = await api.guildEmojis(guild.id);
      setRows(emojis);
    } catch {
      // The list from the guild payload still works if the count fails.
    }
  }, [guild.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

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
      await reload();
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
      await reload();
      toast(`:${emojiName}: was deleted.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete that emoji.', 'error');
    }
  }

  function startRename(emoji: GuildEmoji) {
    setEditing(emoji.id);
    setDraft(emoji.name);
  }

  async function saveRename(emoji: GuildEmoji) {
    const clean = draft.trim().toLowerCase();
    if (clean === emoji.name) {
      setEditing(null);
      return;
    }
    if (!EMOJI_NAME.test(clean)) {
      toast('Use 2 to 24 letters, numbers or underscores.', 'error');
      return;
    }
    try {
      await api.renameGuildEmoji(guild.id, emoji.id, clean);
      setEditing(null);
      await refreshGuild(guild.id);
      await reload();
      toast(`:${emoji.name}: is now :${clean}:. Old messages keep the old name.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not rename that emoji.', 'error');
    }
  }

  async function move(index: number, delta: number) {
    const target = index + delta;
    if (!canEdit || target < 0 || target >= rows.length) return;
    const next = [...rows];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    setRows(next);
    try {
      await api.reorderGuildEmojis(
        guild.id,
        next.map((emoji) => emoji.id),
      );
      await refreshGuild(guild.id);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not move that emoji.', 'error');
      await reload();
    }
  }

  return (
    <section className="space-y-5">
      <div>
        <h2 className="font-display text-lg font-semibold text-white">Custom emoji</h2>
        <p className="mt-1 text-sm leading-relaxed text-slate-400">
          Type a name between two colons in a message, like{' '}
          <code className="rounded bg-ink-700 px-1">:party_parrot:</code>, and everyone in the
          server sees the picture. A server can hold 50.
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
              className="inline-flex min-h-[38px] items-center justify-center gap-2 rounded-[3px] bg-tide-400 px-4 text-sm font-semibold text-white transition hover:bg-tide-500 disabled:opacity-50"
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

      {rows.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-ink-700 px-4 py-10 text-center">
          <SmilePlus size={24} className="mx-auto text-slate-600" />
          <p className="mt-3 text-sm font-medium text-slate-300">No custom emoji yet</p>
          <p className="mt-1 text-xs text-slate-500">
            Add a picture to make this server feel like its own place.
          </p>
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {rows.map((emoji, index) => (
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
              {editing === emoji.id ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <div className="flex min-w-0 flex-1 items-center rounded-md border border-ink-600 bg-ink-900 px-1.5">
                    <span className="text-xs text-slate-500">:</span>
                    <input
                      value={draft}
                      onChange={(event) => setDraft(event.target.value.slice(0, 24))}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void saveRename(emoji);
                        if (event.key === 'Escape') setEditing(null);
                      }}
                      autoFocus
                      maxLength={24}
                      aria-label={`New name for ${emoji.name}`}
                      className="min-w-0 flex-1 bg-transparent px-1 py-1 text-sm text-slate-100 focus:outline-none"
                    />
                    <span className="text-xs text-slate-500">:</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void saveRename(emoji)}
                    title="Save the name"
                    aria-label="Save the name"
                    className="rounded-md p-1.5 text-tide-300 hover:bg-tide-500/15"
                  >
                    <Check size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditing(null)}
                    title="Cancel"
                    aria-label="Cancel the rename"
                    className="rounded-md p-1.5 text-slate-500 hover:bg-ink-700"
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-slate-200">:{emoji.name}:</p>
                  <p className="text-[10px] text-slate-500">
                    {emoji.uses ? `${emoji.uses} ${emoji.uses === 1 ? 'use' : 'uses'}` : 'Not used yet'}
                  </p>
                </div>
              )}
              {canEdit && editing !== emoji.id ? (
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => void move(index, -1)}
                    disabled={index === 0}
                    title="Move up"
                    aria-label={`Move :${emoji.name}: up`}
                    className="rounded-md p-1 text-slate-500 transition hover:bg-ink-700 hover:text-white disabled:opacity-30"
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void move(index, 1)}
                    disabled={index === rows.length - 1}
                    title="Move down"
                    aria-label={`Move :${emoji.name}: down`}
                    className="rounded-md p-1 text-slate-500 transition hover:bg-ink-700 hover:text-white disabled:opacity-30"
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => startRename(emoji)}
                    title={`Rename :${emoji.name}:`}
                    aria-label={`Rename :${emoji.name}:`}
                    className="rounded-md p-1 text-slate-500 transition hover:bg-ink-700 hover:text-white"
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(emoji.id, emoji.name)}
                    title={`Delete :${emoji.name}:`}
                    aria-label={`Delete :${emoji.name}:`}
                    className="rounded-md p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
