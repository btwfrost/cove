import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { store, toast } from '../../../lib/store';
import type { Guild } from '../../../lib/types';
import { Button, inputClass } from '../../ui';

/** Save a server layout and make a new server from it. */
export function TemplateRow({ guild, canEdit }: { guild: Guild; canEdit: boolean }) {
  const [templates, setTemplates] = useState<{ id: string; name: string; createdAt: number }[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const { templates: list } = await api.templates();
      setTemplates(list);
      setSelected((current) => current || list[0]?.id || '');
    } catch {
      setTemplates([]);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      await api.saveTemplate(guild.id);
      await load();
      toast('Server layout saved as a template.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the template.', 'error');
    }
    setBusy(false);
  }

  async function apply() {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const { guild: created } = await api.applyTemplate(selected);
      store.set((state) => ({
        guilds: [...state.guilds.filter((entry) => entry.id !== created.id), created],
      }));
      toast(`${created.name} is ready from the template.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not use the template.', 'error');
    }
    setBusy(false);
  }

  if (!canEdit) return null;
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Server templates</p>
      <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
        Save this server's text and voice channels, folders and roles. Use it to start a new
        server with the same layout. Messages are not copied.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void save()}>
          Save this layout
        </Button>
        {templates.length > 0 ? (
          <>
            <select
              className={`${inputClass} max-w-56`}
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              disabled={busy}
              aria-label="Template"
            >
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </select>
            <Button type="button" disabled={busy || !selected} onClick={() => void apply()}>
              Make a server
            </Button>
          </>
        ) : (
          <span className="self-center text-xs text-slate-500">No saved template yet.</span>
        )}
      </div>
    </div>
  );
}
