import { useState } from 'react';
import { api } from '../../../lib/api';
import { DIRECTORY_TAGS, tagLabel } from '../../../lib/directoryTags';
import { store, toast } from '../../../lib/store';
import type { Guild } from '../../../lib/types';
import { Button, Field, inputClass } from '../../ui';

/** The owner decides whether the public directory may show this server. */
export function DirectoryRow({ guild, isOwner }: { guild: Guild; isOwner: boolean }) {
  const [blurb, setBlurb] = useState(guild.directoryBlurb ?? '');
  const [tags, setTags] = useState<string[]>(guild.directoryTags ?? []);
  const [busy, setBusy] = useState(false);
  const blocked = Boolean(guild.directoryBlocked);
  // The switch follows the server, not a copy, so a block from the operator
  // shows at once, even while this screen is open.
  const listed = Boolean(guild.listed) && !blocked;
  if (!isOwner) return null;

  async function save(next: boolean) {
    setBusy(true);
    try {
      const { guild: updated } = await api.setDirectory(guild.id, {
        listed: next,
        blurb: blurb.trim(),
        tags,
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === updated.id ? { ...updated, role: entry.role } : entry,
        ),
      }));
      setBlurb(updated.directoryBlurb ?? '');
      setTags(updated.directoryTags ?? []);
      toast(
        next
          ? 'This server is in the public directory now.'
          : 'This server is private again.',
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-200">Public directory</p>
          <p className="mt-0.5 text-xs text-slate-500">
            {blocked
              ? 'The operator removed this server from the public directory. You cannot list it again until the operator restores it.'
              : listed
                ? 'Anyone with an account can find this server on the public page and join without an invite.'
                : 'This server is private. People join with an invite code only.'}
          </p>
          {blocked ? (
            <p className="mt-1 text-xs text-slate-500">
              Ask the operator to restore it on the{' '}
              <a className="text-tide-300 hover:underline" href="/contact">
                contact page
              </a>
              .
            </p>
          ) : null}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={listed}
          aria-label="List this server in the public directory"
          disabled={busy || blocked}
          onClick={() => void save(!listed)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-40 ${
            listed ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${
              listed ? 'left-[1.375rem]' : 'left-0.5'
            }`}
          />
        </button>
      </div>

      {listed ? (
        <div className="mt-3">
          <Field label="Short description" hint={`${blurb.length}/160`}>
            <input
              className={inputClass}
              value={blurb}
              onChange={(event) => setBlurb(event.target.value)}
              maxLength={160}
              placeholder="Who is this server for?"
            />
          </Field>
          <div className="mt-3">
            <p className="mb-1 text-xs font-medium text-slate-400">Tags (up to three)</p>
            <div className="flex flex-wrap gap-1.5">
              {DIRECTORY_TAGS.map((tag) => {
                const on = tags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={on}
                    disabled={busy || (!on && tags.length >= 3)}
                    onClick={() =>
                      setTags((current) =>
                        on ? current.filter((entry) => entry !== tag) : [...current, tag],
                      )
                    }
                    className={`rounded-full border px-2.5 py-1 text-xs transition disabled:opacity-40 ${
                      on
                        ? 'border-tide-400 bg-tide-400/15 text-tide-200'
                        : 'border-ink-600 text-slate-400 hover:border-ink-500 hover:text-slate-200'
                    }`}
                  >
                    {tagLabel(tag)}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="mt-2 flex justify-end">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(true)}>
              Save description and tags
            </Button>
          </div>
        </div>
      ) : null}

      <p className="mt-2 text-xs text-slate-500">
        The list shows the name, the icon, the description and the member count. It never
        shows channels or messages.{' '}
        <a className="text-tide-300 hover:underline" href="/servers" target="_blank" rel="noreferrer">
          See the public page
        </a>
        .
      </p>
    </div>
  );
}
