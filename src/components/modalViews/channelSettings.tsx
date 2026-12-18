import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Minus, ShieldCheck, Trash2, X } from 'lucide-react';
import { api } from '../../lib/api';
import { closeModal, store, toast, useApp } from '../../lib/store';
import type { ChannelPermissionName } from '../../lib/types';
import { CHANNEL_PERMISSIONS as SHARED_CHANNEL_PERMISSIONS } from '../../../shared/permissions.js';
import { Button, Field, Modal, inputClass } from '../ui';

export function ChannelSettings({ channelId }: { channelId: string }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const channel = guild?.channels.find((entry) => entry.id === channelId) ?? null;
  const [name, setName] = useState(channel?.name ?? '');
  const [topic, setTopic] = useState(channel?.topic ?? '');
  const [forumTags, setForumTags] = useState((channel?.forumTags ?? []).join(', '));
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState<number>(0);

  useEffect(() => {
    let alive = true;
    fetch(`/api/channels/${channelId}/slowmode`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data) setSlow(Number(data.slowmodeSeconds ?? 0));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [channelId]);

  if (!guild || !channel) return null;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { channel: updated } = await api.updateChannel(channel!.id, {
        name: name.trim() || channel!.name,
        topic,
        ...(channel!.type === 'forum'
          ? {
              forumTags: forumTags
                .split(',')
                .map((entry) => entry.trim())
                .filter(Boolean),
            }
          : {}),
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild!.id
            ? {
                ...entry,
                channels: entry.channels.map((item) =>
                  item.id === updated.id ? updated : item,
                ),
              }
            : entry,
        ),
      }));
      if (channel!.type === 'text') {
        const res = await fetch(`/api/channels/${channel!.id}/slowmode`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seconds: slow }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(data?.error ?? 'Slow mode was not saved.');
        }
      }
      toast('Channel updated.', 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm(`Delete #${channel!.name}? Its messages go too.`)) return;
    try {
      await api.deleteChannel(channel!.id);
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild!.id
            ? { ...entry, channels: entry.channels.filter((item) => item.id !== channel!.id) }
            : entry,
        ),
      }));
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete.', 'error');
    }
  }

  return (
    <Modal title="Channel settings" subtitle={`#${channel.name}`} onClose={closeModal}>
      <form onSubmit={save} className="space-y-4">
        <Field label="Name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={32}
            required
          />
        </Field>
        {channel.type === 'text' ? (
          <Field label="Slow mode" hint="one message per person">
            <select
              className={inputClass}
              value={slow}
              onChange={(event) => setSlow(Number(event.target.value))}
            >
              <option value={0}>Off</option>
              <option value={5}>5 seconds</option>
              <option value={10}>10 seconds</option>
              <option value={30}>30 seconds</option>
              <option value={60}>1 minute</option>
            </select>
          </Field>
        ) : null}
        {channel.type === 'text' || channel.type === 'forum' || channel.type === 'stage' ? (
          <Field label="Topic" hint="optional">
            <input
              className={inputClass}
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              placeholder={
                channel.type === 'forum'
                  ? 'What is this forum for?'
                  : channel.type === 'stage'
                    ? 'What is this stage about?'
                    : 'What is this channel for?'
              }
              maxLength={200}
            />
          </Field>
        ) : null}
        {channel.type === 'forum' ? (
          <Field label="Post tags" hint="comma separated, up to 10">
            <input
              className={inputClass}
              value={forumTags}
              onChange={(event) => setForumTags(event.target.value)}
              placeholder="help, showcase, ideas"
              maxLength={300}
            />
          </Field>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" onClick={() => void remove()}>
            <Trash2 size={15} /> Delete
          </Button>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={closeModal}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

const CHANNEL_PERMISSIONS: { key: ChannelPermissionName; label: string }[] =
  SHARED_CHANNEL_PERMISSIONS.map((entry) => ({
    key: entry.key as ChannelPermissionName,
    label: entry.label,
  }));

type ChannelChoice = 'allow' | 'neutral' | 'deny';

export function ChannelPermissions({ channelId }: { channelId: string }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const channel = guild?.channels.find((entry) => entry.id === channelId) ?? null;
  const [rows, setRows] = useState<Record<string, { allow: string[]; deny: string[] }>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    api
      .channelPermissions(channelId)
      .then(({ overrides }) => {
        if (!alive) return;
        const next: Record<string, { allow: string[]; deny: string[] }> = {};
        for (const row of overrides) next[row.roleId] = { allow: row.allow, deny: row.deny };
        setRows(next);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not read the permissions.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [channelId]);

  if (!guild || !channel) return null;

  // The base roles have fixed ids; made roles come from the server. Admins
  // always keep access, so they have no override row.
  const BASE_IDS = new Set(['owner', 'admin', 'member']);
  const roles = [
    { id: 'member', name: '@everyone', color: '#9aa4b2' },
    ...(guild.roles ?? [])
      .filter((role) => !BASE_IDS.has(role.id))
      .map((role) => ({ id: role.id, name: role.name, color: role.color })),
  ];

  function choiceFor(roleId: string, key: string): ChannelChoice {
    const row = rows[roleId];
    if (row?.allow.includes(key)) return 'allow';
    if (row?.deny.includes(key)) return 'deny';
    return 'neutral';
  }

  async function pick(roleId: string, key: string, choice: ChannelChoice) {
    const before = rows[roleId] ?? { allow: [], deny: [] };
    const next = {
      allow: before.allow.filter((name) => name !== key),
      deny: before.deny.filter((name) => name !== key),
    };
    if (choice === 'allow') next.allow = [...next.allow, key];
    if (choice === 'deny') next.deny = [...next.deny, key];
    setRows((state) => ({ ...state, [roleId]: next }));
    setError(null);
    try {
      await api.saveChannelPermissions(channelId, { roleId, allow: next.allow, deny: next.deny });
    } catch (err) {
      setRows((state) => ({ ...state, [roleId]: before }));
      setError(err instanceof Error ? err.message : 'That change was not saved.');
    }
  }

  return (
    <Modal
      title={`Permissions in #${channel.name}`}
      subtitle="Allow or deny a power for a role. Neutral follows the server role, and a deny always wins."
      width="max-w-lg"
      onClose={closeModal}
    >
      <div className="space-y-3">
        {loading ? <p className="text-xs text-slate-400">Reading the current rules…</p> : null}
        {roles.map((role) => (
          <div key={role.id} className="rounded-lg border border-ink-700 bg-ink-850/60 p-3">
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: role.color }}
              />
              <span className="truncate text-sm font-medium text-slate-200">{role.name}</span>
            </div>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {CHANNEL_PERMISSIONS.map((permission) => {
                const choice = choiceFor(role.id, permission.key);
                const options: { value: ChannelChoice; icon: ReactNode; title: string }[] = [
                  { value: 'allow', icon: <Check size={13} />, title: 'Allow' },
                  { value: 'neutral', icon: <Minus size={13} />, title: 'Neutral' },
                  { value: 'deny', icon: <X size={13} />, title: 'Deny' },
                ];
                return (
                  <div key={permission.key} className="min-w-0">
                    <p className="mb-1 truncate text-[11px] text-slate-500">{permission.label}</p>
                    <div className="inline-flex overflow-hidden rounded-lg border border-ink-650">
                      {options.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          title={`${permission.label}: ${option.title}`}
                          aria-label={`${permission.label}: ${option.title}`}
                          aria-pressed={choice === option.value}
                          onClick={() => void pick(role.id, permission.key, option.value)}
                          className={`px-2 py-1 text-slate-400 transition ${
                            choice === option.value
                              ? option.value === 'allow'
                                ? 'bg-emerald-500/20 text-emerald-200'
                                : option.value === 'deny'
                                  ? 'bg-rose-500/20 text-rose-200'
                                  : 'bg-ink-700 text-slate-200'
                              : 'hover:bg-ink-700/60 hover:text-slate-200'
                          }`}
                        >
                          {option.icon}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        <p className="flex items-start gap-1.5 rounded-lg border border-ink-700 bg-ink-850/60 px-3 py-2 text-[11px] text-slate-500">
          <ShieldCheck size={13} className="mt-0.5 shrink-0" />
          The owner and admins always keep access to every channel.
        </p>

        {error ? (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </p>
        ) : null}

        <div className="flex justify-end">
          <Button type="button" onClick={closeModal}>
            Done
          </Button>
        </div>
      </div>
    </Modal>
  );
}
