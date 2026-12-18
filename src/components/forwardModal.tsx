import { useMemo, useState } from 'react';
import { Forward, Hash } from 'lucide-react';
import { api } from '../lib/api';
import { closeModal, toast, useApp } from '../lib/store';
import { Button, Modal, inputClass } from './ui';

/** Pick a server text channel to receive a copy of one message. */
export function ForwardModal({ messageId }: { messageId: string }) {
  const guilds = useApp((state) => state.guilds);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const destinations = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return guilds.flatMap((guild) =>
      guild.channels
        .filter((channel) => channel.type === 'text')
        .filter(
          (channel) =>
            !needle ||
            channel.name.toLowerCase().includes(needle) ||
            guild.name.toLowerCase().includes(needle),
        )
        .map((channel) => ({ guildName: guild.name, channel })),
    );
  }, [guilds, query]);

  async function forward(channelId: string, channelName: string) {
    if (busy) return;
    setBusy(channelId);
    try {
      await api.forwardMessage(messageId, channelId);
      toast(`Forwarded to #${channelName}.`, 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not forward that message.', 'error');
      setBusy(null);
    }
  }

  return (
    <Modal
      title="Forward message"
      subtitle="Pick a server text channel. The copy shows where the message came from."
      onClose={closeModal}
    >
      <div className="space-y-3">
        <input
          aria-label="Search channels"
          className={inputClass}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search channels or servers"
        />
        <div className="max-h-[300px] space-y-1 overflow-y-auto pr-1">
          {destinations.length === 0 ? (
            <p className="px-1 py-4 text-center text-sm text-slate-500">
              No text channels match that search.
            </p>
          ) : (
            destinations.map(({ guildName, channel }) => (
              <button
                key={channel.id}
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void forward(channel.id, channel.name)}
                className="flex w-full items-center gap-2 rounded-lg border border-transparent px-2.5 py-2 text-left transition hover:border-ink-600 hover:bg-ink-750 disabled:opacity-50"
              >
                <Hash size={15} className="shrink-0 text-slate-500" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-100">
                    {channel.name}
                  </span>
                  <span className="block truncate text-xs text-slate-500">{guildName}</span>
                </span>
                {busy === channel.id ? (
                  <Forward size={14} className="shrink-0 animate-pulse text-tide-300" />
                ) : null}
              </button>
            ))
          )}
        </div>
        <div className="flex justify-end">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}
