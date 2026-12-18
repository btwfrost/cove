import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { toast, useApp } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Button, Field, inputClass } from '../ui';

const MAX_CHANNELS = 8;
const ALLOWED = new Set(['text', 'forum', 'voice', 'stage']);

/** Server settings: welcome screen description and featured channels. */
export function WelcomeSettings({ guild }: { guild: Guild }) {
  const myId = useApp((state) => state.user?.id);
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [description, setDescription] = useState('');
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const canEdit =
    guild.role === 'owner' ||
    guild.role === 'admin' ||
    Boolean(guild.members.find((member) => member.id === myId)?.permissions?.includes('manageGuild'));
  const channels = guild.channels.filter((channel) => ALLOWED.has(channel.type));

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api
      .guildWelcome(guild.id)
      .then((data) => {
        if (!alive) return;
        setEnabled(Boolean(data.enabled));
        setDescription(data.description ?? '');
        setPicked(
          Object.fromEntries(data.channels.map((channel) => [channel.id, channel.description ?? ''])),
        );
      })
      .catch((error) => {
        if (alive) {
          toast(error instanceof Error ? error.message : 'Could not load the welcome screen.', 'error');
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [guild.id]);

  function toggleChannel(channelId: string) {
    setPicked((current) => {
      if (channelId in current) {
        const next = { ...current };
        delete next[channelId];
        return next;
      }
      if (Object.keys(current).length >= MAX_CHANNELS) {
        toast(`Pick up to ${MAX_CHANNELS} channels.`, 'error');
        return current;
      }
      return { ...current, [channelId]: '' };
    });
  }

  async function save() {
    if (saving || !canEdit) return;
    setSaving(true);
    try {
      const data = await api.saveGuildWelcome(guild.id, {
        enabled,
        description,
        channels: channels
          .filter((channel) => channel.id in picked)
          .map((channel) => ({ channelId: channel.id, description: picked[channel.id] ?? '' })),
      });
      setEnabled(Boolean(data.enabled));
      setDescription(data.description ?? '');
      setPicked(
        Object.fromEntries(data.channels.map((channel) => [channel.id, channel.description ?? ''])),
      );
      toast('Welcome screen saved.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the welcome screen.', 'error');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <p className="text-sm text-ink-400">Loading the welcome screen…</p>;
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="font-display text-[20px] font-bold tracking-[-0.01em] text-white">
          Welcome screen
        </h2>
        <p className="mt-0.5 text-sm text-ink-400">
          Show a short welcome and a few channel links when members open this server.
        </p>
      </div>

      <div className="flex items-start justify-between gap-4 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white">Show the welcome screen</p>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-500">
            Members see it until they choose Continue to server.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Show the welcome screen"
          disabled={!canEdit || saving}
          onClick={() => setEnabled((value) => !value)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${
            enabled ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition ${
              enabled ? 'left-[22px]' : 'left-0.5'
            }`}
          />
        </button>
      </div>

      <Field label="Welcome description">
        <textarea
          aria-label="Welcome description"
          value={description}
          disabled={!canEdit}
          maxLength={300}
          rows={3}
          placeholder="Tell new members what this server is about."
          onChange={(event) => setDescription(event.target.value)}
          className={`${inputClass} resize-none`}
        />
      </Field>

      <div>
        <p className="text-sm font-semibold text-white">Featured channels</p>
        <p className="mt-0.5 text-xs text-ink-500">
          Pick up to {MAX_CHANNELS} channels and add a short note for each.
        </p>
        <ul className="mt-2 space-y-2">
          {channels.map((channel) => {
            const checked = channel.id in picked;
            return (
              <li
                key={channel.id}
                className="rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2"
              >
                <label className="flex items-center gap-2 text-sm font-medium text-[#dbdee1]">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!canEdit}
                    onChange={() => toggleChannel(channel.id)}
                    className="accent-tide-400"
                  />
                  {channel.name}
                  <span className="text-[11px] font-normal text-ink-500">{channel.type}</span>
                </label>
                {checked ? (
                  <input
                    type="text"
                    aria-label={`Description for ${channel.name}`}
                    value={picked[channel.id] ?? ''}
                    disabled={!canEdit}
                    maxLength={120}
                    placeholder="What happens here?"
                    onChange={(event) =>
                      setPicked((current) => ({ ...current, [channel.id]: event.target.value }))
                    }
                    className={`${inputClass} mt-2`}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>

      <div className="flex items-center justify-end gap-2">
        <Button type="button" disabled={!canEdit || saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save welcome screen'}
        </Button>
      </div>
      {!canEdit ? (
        <p className="text-xs text-ink-500">Only staff with the manage server permission can change this.</p>
      ) : null}
    </section>
  );
}
