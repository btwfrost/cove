import { useEffect, useState, type FormEvent } from 'react';
import { Hash, Volume2 } from 'lucide-react';
import { api } from '../../lib/api';
import { DIRECTORY_TAGS, tagLabel } from '../../lib/directoryTags';
import { openModal, store, toast } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Avatar, Banner, Button, Field, inputClass } from '../ui';
import { PicturePicker } from '../picture';
import { COLORS } from './shared';

/** Name, icon, colour, old messages and the two-factor rule. */
export function Overview({ guild }: { guild: Guild }) {
  const [name, setName] = useState(guild.name);
  const [color, setColor] = useState(guild.iconColor);
  const [iconId, setIconId] = useState<string | null>(guild.iconUrl ? null : null);
  const [busy, setBusy] = useState(false);
  const canEdit = guild.role === 'owner' || guild.role === 'admin';

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      const { guild: updated } = await api.updateGuild(guild.id, {
        name: name.trim(),
        iconColor: color,
        ...(iconId === null ? {} : { iconMediaId: iconId }),
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === updated.id ? { ...updated, role: entry.role } : entry,
        ),
      }));
      toast('Server updated.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <form onSubmit={save} className="space-y-4">
      <div className="overflow-hidden rounded-2xl border border-ink-700">
        <Banner color={color} height={64} />
        <div className="-mt-6 flex items-end gap-3 bg-ink-900/50 px-3 pb-3">
          <Avatar name={name || guild.name} color={color} size={52} rounded="squircle" src={guild.iconUrl} />
          <div className="min-w-0 flex-1 pb-1">
            <p className="truncate text-sm font-semibold text-slate-100">{name || guild.name}</p>
            <p className="flex items-center gap-2 text-xs text-slate-500">
              <span>{guild.members.length} members</span>
              <span>·</span>
              <span>{guild.channels.length} channels</span>
            </p>
          </div>
        </div>
      </div>

      <PicturePicker
        label="Server icon"
        kind="icon"
        url={guild.iconUrl}
        color={color}
        name={name || guild.name}
        disabled={!canEdit}
        onUploaded={async (media) => {
          setIconId(media.id);
          const { guild: updated } = await api.updateGuild(guild.id, { iconMediaId: media.id });
          store.set((state) => ({
            guilds: state.guilds.map((entry) =>
              entry.id === updated.id ? { ...updated, role: entry.role } : entry,
            ),
          }));
        }}
        onClear={async () => {
          const { guild: updated } = await api.updateGuild(guild.id, { iconMediaId: null });
          setIconId(null);
          store.set((state) => ({
            guilds: state.guilds.map((entry) =>
              entry.id === updated.id ? { ...updated, role: entry.role } : entry,
            ),
          }));
        }}
      />

      <Field label="Server name">
        <input
          className={inputClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={32}
          required
          disabled={!canEdit}
        />
      </Field>

      <Field label="Fallback colour" hint="shown when there is no icon">
        <div className="flex flex-wrap gap-2">
          {COLORS.map((value) => (
            <button
              key={value}
              type="button"
              disabled={!canEdit}
              onClick={() => setColor(value)}
              className={`h-8 w-8 rounded-xl transition disabled:opacity-40 ${
                color === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
              }`}
              style={{ background: value }}
              aria-label={`Colour ${value}`}
            />
          ))}
        </div>
      </Field>

      <RetentionRow guild={guild} canEdit={canEdit} />

      <TwoFactorRow guild={guild} isOwner={guild.role === 'owner' && canEdit} />

      <DirectoryRow guild={guild} isOwner={guild.role === 'owner' && canEdit} />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-700 pt-3">
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" onClick={() => openModal({ kind: 'invite' })}>
            Invite people
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => openModal({ kind: 'create-channel', type: 'text' })}
          >
            <Hash size={14} /> New channel
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => openModal({ kind: 'create-channel', type: 'voice' })}
          >
            <Volume2 size={14} /> New voice room
          </Button>
        </div>
        <Button type="submit" disabled={busy || !canEdit}>
          {busy ? 'Saving…' : 'Save changes'}
        </Button>
      </div>
    </form>
  );
}

/** The owner decides whether the public directory may show this server. */
function DirectoryRow({ guild, isOwner }: { guild: Guild; isOwner: boolean }) {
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
    <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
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

/** How long this server keeps its messages. Off means for ever. */
function RetentionRow({ guild, canEdit }: { guild: Guild; canEdit: boolean }) {
  const [days, setDays] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const OPTIONS = [
    { value: 0, label: 'Keep for ever' },
    { value: 30, label: '30 days' },
    { value: 90, label: '90 days' },
    { value: 365, label: 'One year' },
  ];

  useEffect(() => {
    let alive = true;
    fetch(`/api/guilds/${guild.id}/retention`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data) setDays(Number(data.retentionDays ?? 0));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function choose(value: number) {
    setBusy(true);
    const before = days;
    setDays(value);
    try {
      const res = await fetch(`/api/guilds/${guild.id}/retention`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ days: value }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? 'Could not save.');
      }
      toast(value === 0 ? 'Messages are kept for ever.' : `Old messages go after ${value} days.`, 'info');
    } catch (error) {
      setDays(before);
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Old messages</p>
      <p className="mt-0.5 text-xs text-slate-500">
        Messages older than this are deleted. Files stay, text goes.
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            disabled={!canEdit || busy || days === null}
            onClick={() => void choose(option.value)}
            className={`rounded-lg px-2.5 py-1 text-xs transition ${
              days === option.value
                ? 'bg-tide-400 font-semibold text-ink-900'
                : 'border border-ink-600 text-slate-300 hover:text-white'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Only the owner may ask admins to use two-factor sign-in. */
function TwoFactorRow({ guild, isOwner }: { guild: Guild; isOwner: boolean }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch(`/api/guilds/${guild.id}/admin-2fa`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data) setOn(Boolean(data.requireAdmin2fa));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function choose(value: boolean) {
    setBusy(true);
    const before = on;
    setOn(value);
    try {
      const res = await fetch(`/api/guilds/${guild.id}/admin-2fa`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ require: value }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? 'Could not save.');
      }
      toast(
        value
          ? 'Admins must turn on two-factor before they can remove people or channels.'
          : 'Admins no longer need two-factor.',
        'info',
      );
    } catch (error) {
      setOn(before);
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-200">Require two-factor for admins</p>
          <p className="mt-0.5 text-xs text-slate-500">
            An admin without two-factor sign-in cannot remove members or delete channels. You, the
            owner, can always act.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on === true}
          aria-label="Require two-factor for admins"
          disabled={!isOwner || busy || on === null}
          onClick={() => void choose(!on)}
          className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-40 ${
            on ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${
              on ? 'left-[1.375rem]' : 'left-0.5'
            }`}
          />
        </button>
      </div>
      {!isOwner ? (
        <p className="mt-1 text-[11px] text-slate-600">Only the owner can change this.</p>
      ) : null}
    </div>
  );
}
