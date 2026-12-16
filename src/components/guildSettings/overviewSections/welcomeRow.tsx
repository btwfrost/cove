import { useState } from 'react';
import { api } from '../../../lib/api';
import { store, toast } from '../../../lib/store';
import type { Guild } from '../../../lib/types';
import { Button, Field, inputClass } from '../../ui';

/** Where join messages go, and the words they use. */
export function WelcomeRow({ guild, canEdit }: { guild: Guild; canEdit: boolean }) {
  const [channelId, setChannelId] = useState(guild.welcomeChannelId ?? '');
  const [message, setMessage] = useState(guild.welcomeMessage ?? '');
  const [busy, setBusy] = useState(false);
  const textChannels = guild.channels.filter((channel) => channel.type === 'text');

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      const { guild: updated } = await api.updateGuild(guild.id, {
        welcomeChannelId: channelId || null,
        welcomeMessage: message.trim(),
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === updated.id ? { ...updated, role: entry.role } : entry,
        ),
      }));
      setMessage(updated.welcomeMessage ?? '');
      toast('Join message settings saved.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Join messages</p>
      <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
        New members get one greeting. Pick its channel and change its words. The default is
        #welcome, then #general, then the first text channel.
      </p>
      <div className="mt-3 space-y-3">
        <Field label="Channel">
          <select
            className={inputClass}
            value={channelId}
            onChange={(event) => setChannelId(event.target.value)}
            disabled={!canEdit || busy}
          >
            <option value="">Automatic (#welcome, then #general)</option>
            {textChannels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                #{channel.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Message" hint={`${message.length}/200`}>
          <input
            className={inputClass}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            maxLength={200}
            placeholder="joined the server. Say hello!"
            disabled={!canEdit || busy}
          />
        </Field>
        <div className="flex justify-end">
          <Button type="button" variant="ghost" disabled={!canEdit || busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save join message'}
          </Button>
        </div>
      </div>
    </div>
  );
}
