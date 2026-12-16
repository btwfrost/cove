import { useState, type FormEvent } from 'react';
import { Globe } from 'lucide-react';
import { api } from '../../lib/api';
import type { DeveloperBot, Listing } from './types';

/** The directory switch for one bot. The description is public, so keep it short. */
export function BotDirectoryEditor({
  bot,
  current,
  onSaved,
  onCancel,
}: {
  bot: DeveloperBot;
  current?: Listing;
  onSaved: (entry: Listing) => void;
  onCancel: () => void;
}) {
  const [description, setDescription] = useState(current?.description ?? '');
  const [listed, setListed] = useState(current?.listed ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault();
    if (listed && !description.trim()) {
      setError('Write a description before you list this bot.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.setBotListing(bot.id, {
        description: description.trim(),
        listed,
      });
      onSaved({ description: result.bot.description, listed: result.bot.listed });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the listing.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={save}
      className="mt-3 rounded-lg border border-tide-500/30 bg-black/20 p-3"
    >
      <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
        <Globe size={13} /> Public bot directory
      </p>
      <label className="mt-2 block text-xs text-slate-400">
        What does it do?{' '}
        <span className="text-slate-500">({description.length}/200)</span>
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value.slice(0, 200))}
          rows={2}
          maxLength={200}
          placeholder="Replies to !ping with pong."
          className="mt-1 block w-full resize-y rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
        />
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-400">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={listed}
            onChange={(event) => setListed(event.target.checked)}
            disabled={busy}
            className="accent-tide-500"
          />
          List in the public directory
        </label>
        <a
          href="/bots/directory"
          target="_blank"
          rel="noreferrer"
          className="text-tide-300 hover:text-tide-200"
        >
          See the directory
        </a>
      </div>
      {listed && !description.trim() ? (
        <p className="mt-1 text-xs text-amber-300">Write a description before you list it.</p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-red-300">{error}</p> : null}
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-lg border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          disabled={busy || (listed && !description.trim())}
          className="rounded-[4px] bg-tide-500 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save listing'}
        </button>
      </div>
    </form>
  );
}
