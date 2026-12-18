import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { toast, useApp } from '../../lib/store';
import type { Guild, Webhook } from '../../lib/types';
import { Button, Field, inputClass } from '../ui';

/** Server settings: incoming webhooks with copy-once token URLs. */
export function WebhookSettings({ guild }: { guild: Guild }) {
  const myId = useApp((state) => state.user?.id);
  const canEdit =
    guild.role === 'owner' ||
    guild.role === 'admin' ||
    Boolean(guild.members.find((member) => member.id === myId)?.permissions?.includes('manageGuild'));
  const textChannels = guild.channels.filter((channel) => channel.type === 'text');
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [channelId, setChannelId] = useState(textChannels[0]?.id ?? '');
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function load() {
    try {
      const data = await api.guildWebhooks(guild.id);
      setWebhooks(data.webhooks);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not load webhooks.', 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id]);

  useEffect(() => {
    if (!channelId && textChannels[0]) setChannelId(textChannels[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id, textChannels.length]);

  async function create() {
    if (busy || !canEdit) return;
    if (!name.trim()) {
      toast('Give the webhook a name.', 'error');
      return;
    }
    if (!channelId) {
      toast('Make a text channel first.', 'error');
      return;
    }
    setBusy('create');
    try {
      const data = await api.createWebhook(guild.id, { name: name.trim(), channelId });
      setCreatedUrl(`${window.location.origin}${data.url}`);
      setName('');
      await load();
      toast('Webhook created.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create the webhook.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function rotate(webhook: Webhook) {
    if (busy || !canEdit) return;
    setBusy(`rotate:${webhook.id}`);
    try {
      const data = await api.rotateWebhook(guild.id, webhook.id);
      setCreatedUrl(`${window.location.origin}${data.url}`);
      toast('Webhook token rotated. The old URL no longer works.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not rotate the token.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function remove(webhook: Webhook) {
    if (busy || !canEdit) return;
    setBusy(`delete:${webhook.id}`);
    try {
      await api.deleteWebhook(guild.id, webhook.id);
      setWebhooks((current) => current.filter((entry) => entry.id !== webhook.id));
      toast('Webhook deleted.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete the webhook.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function copyUrl() {
    if (!createdUrl) return;
    try {
      await navigator.clipboard.writeText(createdUrl);
      toast('Webhook URL copied.', 'success');
    } catch {
      toast('Could not copy. Select the URL and copy it.', 'error');
    }
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="font-display text-[20px] font-bold tracking-[-0.01em] text-white">
          Webhooks
        </h2>
        <p className="mt-0.5 text-sm text-ink-400">
          Let other services post messages and embeds into a text channel with a private URL.
        </p>
      </div>

      <div className="space-y-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
        <p className="text-sm font-semibold text-white">New webhook</p>
        <Field label="Webhook name">
          <input
            aria-label="Webhook name"
            value={name}
            disabled={!canEdit || busy !== null}
            maxLength={80}
            placeholder="Build monitor"
            onChange={(event) => setName(event.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Channel">
          <select
            aria-label="Webhook channel"
            value={channelId}
            disabled={!canEdit || busy !== null}
            onChange={(event) => setChannelId(event.target.value)}
            className={inputClass}
          >
            {textChannels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                #{channel.name}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex justify-end">
          <Button
            type="button"
            disabled={!canEdit || busy !== null || !textChannels.length}
            onClick={() => void create()}
          >
            {busy === 'create' ? 'Creating…' : 'Create webhook'}
          </Button>
        </div>
      </div>

      {createdUrl ? (
        <div className="space-y-2 rounded-lg border border-tide-500/40 bg-tide-500/10 p-3">
          <p className="text-sm font-semibold text-white">Copy this URL now</p>
          <p className="text-xs text-ink-300">
            The token in the URL is shown only here. Rotate the token to get a new one.
          </p>
          <div className="flex gap-2">
            <input
              readOnly
              aria-label="Webhook URL"
              value={createdUrl}
              onFocus={(event) => event.currentTarget.select()}
              className={`${inputClass} min-w-0 flex-1 font-mono text-xs`}
            />
            <Button type="button" variant="subtle" onClick={() => void copyUrl()}>
              Copy
            </Button>
          </div>
        </div>
      ) : null}

      <div>
        <p className="text-sm font-semibold text-white">Server webhooks</p>
        {loading ? (
          <p className="mt-2 text-xs text-ink-500">Loading webhooks…</p>
        ) : webhooks.length === 0 ? (
          <p className="mt-2 text-xs text-ink-500">No webhooks yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {webhooks.map((webhook) => (
              <li
                key={webhook.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-white">{webhook.name}</p>
                  <p className="text-xs text-ink-500">#{webhook.channelName ?? 'channel'}</p>
                </div>
                <Button
                  type="button"
                  variant="subtle"
                  disabled={!canEdit || busy !== null}
                  onClick={() => void rotate(webhook)}
                >
                  Rotate token
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  disabled={!canEdit || busy !== null}
                  onClick={() => void remove(webhook)}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {!canEdit ? (
        <p className="text-xs text-ink-500">Only staff with the manage server permission can change webhooks.</p>
      ) : null}
    </section>
  );
}
