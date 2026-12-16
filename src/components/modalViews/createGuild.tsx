import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { api } from '../../lib/api';
import { closeModal, toast } from '../../lib/store';
import { Button, Field, Modal, inputClass } from '../ui';
import { revealGuild } from './shared';

const COLORS = ['#5865f2', '#7c9cff', '#f7a3ff', '#ffb86b', '#ff7a8a', '#9fe870', '#8cd6ff', '#c6a4ff'];

type DiscordPreview = Awaited<ReturnType<typeof api.discordPreview>>['preview'];

export function CreateGuild() {
  const [mode, setMode] = useState<'new' | 'discord'>('new');
  const [name, setName] = useState('');
  const [color, setColor] = useState(COLORS[0]);
  const [busy, setBusy] = useState(false);
  const [guildId, setGuildId] = useState('');
  const [token, setToken] = useState('');
  const [preview, setPreview] = useState<DiscordPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [importError, setImportError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { guild } = await api.createGuild({ name: name.trim(), iconColor: color });
      revealGuild(guild);
      toast(`${guild.name} is ready.`, 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create the server.', 'error');
      setBusy(false);
    }
  }

  async function readDiscord() {
    if (previewBusy) return;
    setPreviewBusy(true);
    setImportError('');
    setPreview(null);
    try {
      const result = await api.discordPreview({ guildId: guildId.trim(), token: token.trim() });
      setPreview(result.preview);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not read that server.');
    }
    setPreviewBusy(false);
  }

  async function importDiscord() {
    if (!preview || busy) return;
    setBusy(true);
    setImportError('');
    try {
      const { guild, warnings } = await api.discordImport({
        guildId: guildId.trim(),
        token: token.trim(),
      });
      setToken('');
      revealGuild(guild);
      toast(
        warnings.length
          ? `${guild.name} is ready. Read the import notes in the server settings.`
          : `${guild.name} is ready.`,
        'success',
      );
      closeModal();
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not finish the import.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Create a server"
      subtitle="A home for your people. You can rename it later."
      onClose={closeModal}
    >
      <div className="mb-4 grid grid-cols-2 rounded-[4px] bg-ink-900 p-1 text-sm">
        <button
          type="button"
          onClick={() => setMode('new')}
          className={`rounded-[3px] px-3 py-1.5 font-medium transition ${
            mode === 'new' ? 'bg-ink-650 text-white' : 'text-ink-400 hover:text-[#dbdee1]'
          }`}
        >
          New server
        </button>
        <button
          type="button"
          onClick={() => setMode('discord')}
          className={`rounded-[3px] px-3 py-1.5 font-medium transition ${
            mode === 'discord' ? 'bg-ink-650 text-white' : 'text-ink-400 hover:text-[#dbdee1]'
          }`}
        >
          Import from Discord
        </button>
      </div>

      {mode === 'new' ? (
        <form onSubmit={submit} className="space-y-4">
          <Field label="Server name">
            <input
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Night Shift"
              maxLength={32}
              required
              minLength={2}
            />
          </Field>

          <Field label="Icon color">
            <div className="flex flex-wrap gap-2">
              {COLORS.map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setColor(value)}
                  className={`h-8 w-8 rounded-full transition ${
                    color === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
                  }`}
                  style={{ background: value }}
                  aria-label={`Color ${value}`}
                />
              ))}
            </div>
          </Field>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={closeModal}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || name.trim().length < 2}>
              {busy ? 'Creating…' : 'Create server'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <div className="rounded-lg border border-ink-700 bg-ink-900/60 p-3 text-xs leading-relaxed text-slate-400">
            Add your own Discord bot to the server, then paste its token here. Cove reads
            the server once. The token is not saved. The icon, channels, categories and roles
            are copied; members and old messages are not.
          </div>
          <Field label="Discord server ID">
            <input
              className={inputClass}
              value={guildId}
              onChange={(event) => {
                setGuildId(event.target.value.replace(/[^0-9]/g, '').slice(0, 20));
                setPreview(null);
              }}
              inputMode="numeric"
              placeholder="123456789012345678"
              maxLength={20}
            />
          </Field>
          <Field label="Bot token" hint="Needed for this import only. It is not stored.">
            <input
              className={inputClass}
              type="password"
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                setPreview(null);
              }}
              autoComplete="off"
              placeholder="Discord bot token"
              maxLength={200}
            />
          </Field>
          {importError ? <p className="text-xs text-rose-300">{importError}</p> : null}
          {preview ? (
            <div className="rounded-lg border border-tide-500/30 bg-tide-500/5 p-3">
              <p className="text-sm font-semibold text-white">{preview.name}</p>
              <p className="mt-1 text-xs text-slate-400">
                {preview.counts.categories} categories · {preview.counts.channels} channels ·{' '}
                {preview.counts.roles} roles · {preview.counts.emojis} emoji
              </p>
              <p className="mt-2 text-xs leading-relaxed text-slate-500">
                The server is made only when you press Import. Nothing has changed in Discord.
              </p>
              {preview.warnings.length ? (
                <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto text-[11px] leading-relaxed text-amber-200">
                  {preview.warnings.map((warning) => (
                    <li key={warning}>• {warning}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={closeModal}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={previewBusy || busy || !guildId || !token}
              onClick={() => void readDiscord()}
            >
              {previewBusy ? <Loader2 size={14} className="animate-spin" /> : null}
              {preview ? 'Read again' : 'Preview'}
            </Button>
            <Button
              type="button"
              disabled={!preview || busy}
              onClick={() => void importDiscord()}
            >
              {busy ? 'Importing…' : 'Import server'}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
