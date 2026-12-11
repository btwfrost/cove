import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Crown,
  Hash,
  LogOut,
  Pencil,
  Plus,
  Shield,
  Trash2,
  Users,
  Volume2,
} from 'lucide-react';
import { api } from '../lib/api';
import { removeGuild } from '../lib/chat';
import { closeModal, openModal, store, toast, useApp } from '../lib/store';
import type { Guild, GuildMember, GuildRole, PermissionName, Role } from '../lib/types';
import { Avatar, Banner, Button, Field, inputClass } from './ui';
import { PicturePicker } from './picture';

const COLORS = ['#3ee0bb', '#7c9cff', '#f7a3ff', '#ffb86b', '#ff7a8a', '#9fe870', '#8cd6ff', '#c6a4ff'];

const BASE_ROLE_IDS = ['owner', 'admin', 'member'];

/** The bits a made role may hold. Matches what the server accepts. */
const MADE_ROLE_PERMISSIONS: { id: PermissionName; label: string; hint: string }[] = [
  { id: 'sendMessages', label: 'Send messages', hint: 'Talk in text channels' },
  { id: 'addReactions', label: 'Add reactions', hint: 'React to messages' },
  { id: 'createInvites', label: 'Create invites', hint: 'Make invite links' },
  { id: 'manageChannels', label: 'Manage channels', hint: 'Create, rename, delete channels' },
  { id: 'mentionEveryone', label: 'Mention everyone', hint: 'Use @everyone and @here' },
];

const PERMISSION_LABEL: Record<string, string> = Object.fromEntries(
  MADE_ROLE_PERMISSIONS.map((entry) => [entry.id, entry.label]),
);

/** Reloads one guild from the server, so roles and counts stay true. */
async function refreshGuild(guildId: string) {
  try {
    const data = await api.bootstrap();
    const fresh = data.guilds.find((entry) => entry.id === guildId);
    if (!fresh) return;
    store.set((state) => ({
      guilds: state.guilds.map((entry) =>
        entry.id === guildId ? { ...fresh, role: entry.role } : entry,
      ),
    }));
  } catch {
    /* keep the list we have */
  }
}

const ROLE_ROWS: { label: string; owner: string; admin: string; member: string }[] = [
  { label: 'Change the server name, colour and icon', owner: 'Yes', admin: 'Yes', member: 'No' },
  { label: 'Create, rename and delete channels', owner: 'Yes', admin: 'Yes', member: 'No' },
  { label: 'Make admins and take admin away', owner: 'Yes', admin: 'No', member: 'No' },
  { label: 'Remove members', owner: 'Everyone', admin: 'Members', member: 'No' },
  { label: 'Remove another admin', owner: 'Yes', admin: 'No', member: 'No' },
  { label: 'Create invite codes', owner: 'Yes', admin: 'Yes', member: 'Yes' },
  { label: 'Hand over the server', owner: 'Yes', admin: 'No', member: 'No' },
  { label: 'Delete the server', owner: 'Yes', admin: 'No', member: 'No' },
];

type Tab = 'overview' | 'roles' | 'members' | 'invites' | 'danger';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'roles', label: 'Roles' },
  { id: 'members', label: 'Members' },
  { id: 'invites', label: 'Invites' },
  { id: 'danger', label: 'Danger zone' },
];

const TAB_SLUGS: Record<Tab, string> = {
  overview: '/settings/server',
  roles: '/settings/server/roles',
  members: '/settings/server/members',
  invites: '/settings/server/invites',
  danger: '/settings/server/danger',
};

function tabFromPath(pathname: string): Tab | null {
  const clean = pathname.replace(/\/+$/, '').toLowerCase();
  for (const [tab, slug] of Object.entries(TAB_SLUGS) as [Tab, string][]) {
    if (clean === slug) return tab;
  }
  return null;
}

export function GuildSettings({ initialTab }: { initialTab?: string }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const [tab, setTab] = useState<Tab>(() => {
    const fromPath = tabFromPath(window.location.pathname);
    if (fromPath) return fromPath;
    const wanted = String(initialTab ?? '').toLowerCase();
    return (Object.keys(TAB_SLUGS) as Tab[]).find((one) => one === wanted) ?? 'overview';
  });

  useEffect(() => {
    const onPop = () => {
      const next = tabFromPath(window.location.pathname);
      if (next) setTab(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  function changeTab(next: Tab) {
    setTab(next);
    window.history.replaceState({}, '', TAB_SLUGS[next]);
  }

  function leave() {
    window.history.replaceState({}, '', '/');
    closeModal();
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') leave();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!guild) return null;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ink-900">
      <header className="flex shrink-0 items-center gap-3 border-b border-ink-700 px-4 py-3 sm:px-6">
        <button
          type="button"
          onClick={leave}
          title="Back"
          aria-label="Back to Cove"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-ink-600 text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          <ArrowLeft size={16} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-[0.68rem] font-semibold uppercase tracking-[0.16em] text-slate-500">
            Server settings
          </p>
          <p className="truncate font-display text-lg font-semibold text-white">{guild.name}</p>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-ink-800 p-2 sm:w-56 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:border-r sm:p-3">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => changeTab(entry.id)}
              className={`shrink-0 rounded-xl px-3 py-2 text-left text-sm font-medium transition ${
                tab === entry.id
                  ? 'bg-ink-650 text-white'
                  : entry.id === 'danger'
                    ? 'text-rose-300/80 hover:bg-rose-500/10 hover:text-rose-200'
                    : 'text-slate-400 hover:bg-ink-700 hover:text-slate-200'
              }`}
            >
              {entry.label}
            </button>
          ))}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mx-auto w-full max-w-2xl">
            {tab === 'overview' ? <Overview guild={guild} /> : null}
            {tab === 'roles' ? <Roles guild={guild} /> : null}
            {tab === 'members' ? <Members guild={guild} /> : null}
            {tab === 'invites' ? <Invites guild={guild} /> : null}
            {tab === 'danger' ? <Danger guild={guild} /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- overview */

function Overview({ guild }: { guild: Guild }) {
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

/* ------------------------------------------------------------------- roles */

function Roles({ guild }: { guild: Guild }) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [name, setName] = useState('');
  const [color, setColor] = useState(COLORS[2]);
  const [perms, setPerms] = useState<PermissionName[]>([]);
  const [busy, setBusy] = useState(false);

  const counts = guild.members.reduce(
    (total, member) => {
      total[member.role] += 1;
      return total;
    },
    { owner: 0, admin: 0, member: 0 } as Record<Role, number>,
  );

  const isOwner = guild.role === 'owner';
  const made = (guild.roles ?? []).filter((role) => !BASE_ROLE_IDS.includes(role.id));

  function startCreate() {
    setEditing('new');
    setName('');
    setColor(COLORS[2]);
    setPerms(['sendMessages']);
  }

  function startEdit(role: GuildRole) {
    setEditing(role.id);
    setName(role.name);
    setColor(role.color);
    setPerms(role.permissions.filter((entry): entry is PermissionName => entry in PERMISSION_LABEL));
  }

  function toggle(permission: PermissionName) {
    setPerms((list) =>
      list.includes(permission) ? list.filter((entry) => entry !== permission) : [...list, permission],
    );
  }

  async function saveRole() {
    if (busy) return;
    if (!name.trim()) {
      toast('Give the role a name.', 'error');
      return;
    }
    setBusy(true);
    try {
      if (editing === 'new') {
        await api.createRole(guild.id, { name: name.trim(), color, permissions: perms });
      } else if (editing) {
        await api.updateRole(guild.id, editing, { name: name.trim(), color, permissions: perms });
      }
      await refreshGuild(guild.id);
      toast(editing === 'new' ? 'Role made.' : 'Role saved.', 'success');
      setEditing(null);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the role.', 'error');
    }
    setBusy(false);
  }

  async function removeRole(role: GuildRole) {
    if (!window.confirm(`Delete ${role.name}? Anyone with it loses those powers.`)) return;
    try {
      await api.deleteRole(guild.id, role.id);
      await refreshGuild(guild.id);
      toast('Role deleted.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete it.', 'error');
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-slate-400">
        Every server has three base roles. The owner can also make roles with a few permissions, so
        people can help without being a full admin.
      </p>

      <div className="grid gap-2">
        {(
          [
            ['owner', Crown, 'Runs the server. One person only.', 'text-amber-300'],
            ['admin', Shield, 'Helps run the server. Cannot change roles.', 'text-tide-300'],
            ['member', Users, 'Talks, joins voice, and invites people.', 'text-slate-300'],
          ] as const
        ).map(([role, Icon, text, tone]) => (
          <div key={role} className="flex items-start gap-3 rounded-xl border border-ink-700 bg-ink-900/50 p-3">
            <Icon size={17} className={`mt-0.5 shrink-0 ${tone}`} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold capitalize text-slate-100">
                {role} <span className="font-normal text-slate-500">· {counts[role]}</span>
              </p>
              <p className="text-xs text-slate-500">{text}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="overflow-x-auto rounded-xl border border-ink-700">
        <table className="w-full min-w-[380px] text-left text-xs">
          <thead className="bg-ink-900/70 text-slate-400">
            <tr>
              <th className="px-3 py-2 font-semibold">Permission</th>
              <th className="px-2 py-2 font-semibold">Owner</th>
              <th className="px-2 py-2 font-semibold">Admin</th>
              <th className="px-2 py-2 font-semibold">Member</th>
            </tr>
          </thead>
          <tbody>
            {ROLE_ROWS.map((row) => (
              <tr key={row.label} className="border-t border-ink-700/70 text-slate-400">
                <td className="px-3 py-2">{row.label}</td>
                <td className="px-2 py-2 text-tide-200">{row.owner}</td>
                <td className="px-2 py-2 text-slate-300">{row.admin}</td>
                <td className="px-2 py-2 text-slate-500">{row.member}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-2 border-t border-ink-700 pt-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-200">Made roles</h3>
          {isOwner ? (
            <button
              type="button"
              onClick={startCreate}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-tide-500/50 hover:text-white"
            >
              <Plus size={13} /> New role
            </button>
          ) : null}
        </div>

        {made.length === 0 && editing === null ? (
          <p className="rounded-xl border border-ink-700 bg-ink-900/50 px-3 py-3 text-xs leading-relaxed text-slate-500">
            No made roles yet. A made role is a small set of powers you can hand out: for example a
            Helper who can make channels, or a Quiet role that cannot post.
          </p>
        ) : null}

        <ul className="space-y-2">
          {made.map((role) => (
            <li key={role.id} className="rounded-xl border border-ink-700 bg-ink-900/50 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ background: role.color }}
                />
                <p className="min-w-0 flex-1 truncate text-sm font-medium text-slate-200">
                  {role.name}
                </p>
                <span className="shrink-0 text-[11px] text-slate-500">
                  {role.memberCount} {role.memberCount === 1 ? 'person' : 'people'}
                </span>
                {isOwner ? (
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => startEdit(role)}
                      title="Edit this role"
                      className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:text-slate-200"
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeRole(role)}
                      title="Delete this role"
                      className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {role.permissions.length === 0 ? (
                  <span className="text-[11px] text-slate-500">No extra powers</span>
                ) : (
                  role.permissions.map((permission) => (
                    <span
                      key={permission}
                      className="rounded-md bg-ink-800 px-1.5 py-0.5 text-[10px] text-slate-400"
                    >
                      {PERMISSION_LABEL[permission] ?? permission}
                    </span>
                  ))
                )}
              </div>
            </li>
          ))}
        </ul>

        {editing ? (
          <div className="rounded-xl border border-tide-500/30 bg-ink-900/60 p-3">
            <p className="text-sm font-semibold text-slate-200">
              {editing === 'new' ? 'New role' : 'Edit role'}
            </p>

            <div className="mt-2 space-y-2">
              <input
                className={inputClass}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Helper"
                maxLength={24}
                aria-label="Role name"
              />

              <div className="flex flex-wrap gap-1.5">
                {COLORS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setColor(value)}
                    className={`h-6 w-6 rounded-lg transition ${
                      color === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-900' : ''
                    }`}
                    style={{ background: value }}
                    aria-label={`Role colour ${value}`}
                  />
                ))}
              </div>

              <div className="grid gap-1.5 sm:grid-cols-2">
                {MADE_ROLE_PERMISSIONS.map((entry) => (
                  <label
                    key={entry.id}
                    className="flex items-start gap-2 rounded-lg border border-ink-700 px-2.5 py-2 text-xs"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 accent-tide-400"
                      checked={perms.includes(entry.id)}
                      onChange={() => toggle(entry.id)}
                    />
                    <span>
                      <span className="block text-slate-200">{entry.label}</span>
                      <span className="block text-[10px] text-slate-500">{entry.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setEditing(null)} disabled={busy}>
                Cancel
              </Button>
              <Button type="button" onClick={() => void saveRole()} disabled={busy || !name.trim()}>
                {busy ? 'Saving…' : editing === 'new' ? 'Make role' : 'Save role'}
              </Button>
            </div>
          </div>
        ) : null}

        <p className="text-[11px] leading-relaxed text-slate-500">
          {isOwner
            ? 'Made roles cannot give away the server: they never include managing the server or removing people. Hand them out in the Members tab.'
            : 'Only the owner can make or change roles. Ask them if you need one.'}
        </p>
      </div>

      <p className="text-[11px] leading-relaxed text-slate-500">
        {guild.role === 'owner'
          ? 'Change the base role in the Members tab, or click a person in the member list.'
          : 'Only the owner can change the base roles. Ask them if someone needs a different one.'}
      </p>
    </div>
  );
}

/* ----------------------------------------------------------------- members */

function Members({ guild }: { guild: Guild }) {
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const me = useApp((state) => state.user);
  const isOwner = guild.role === 'owner';
  const isAdmin = guild.role === 'admin';
  const madeRoles = (guild.roles ?? []).filter((role) => !BASE_ROLE_IDS.includes(role.id));

  const shown = guild.members.filter((member) =>
    `${member.displayName} ${member.username}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  async function setRole(userId: string, role: 'admin' | 'member') {
    setBusyId(userId);
    try {
      await api.setMemberRole(guild.id, userId, role);
      toast('Role updated. Everyone sees it at once.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the role.', 'error');
    }
    setBusyId(null);
  }

  async function kick(userId: string, displayName: string) {
    if (!window.confirm(`Remove ${displayName} from ${guild.name}?`)) return;
    setBusyId(userId);
    try {
      await api.kickMember(guild.id, userId);
      toast(`${displayName} was removed.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not remove them.', 'error');
    }
    setBusyId(null);
  }

  async function toggleRole(member: GuildMember, role: GuildRole) {
    const current = member.roleIds ?? [];
    const next = current.includes(role.id)
      ? current.filter((id) => id !== role.id)
      : [...current, role.id];
    setBusyId(member.id);
    try {
      await api.setMemberRoles(guild.id, member.id, next);
      await refreshGuild(guild.id);
      toast(next.includes(role.id) ? `${role.name} given.` : `${role.name} taken away.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the role.', 'error');
    }
    setBusyId(null);
  }

  async function transfer(userId: string, displayName: string) {
    if (!window.confirm(`Make ${displayName} the owner? You become an admin and cannot undo this yourself.`)) {
      return;
    }
    setBusyId(userId);
    try {
      await api.transferOwnership(guild.id, userId);
      toast(`${displayName} now owns ${guild.name}.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not hand over the server.', 'error');
    }
    setBusyId(null);
  }

  return (
    <div className="space-y-3">
      <input
        className={inputClass}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Find a member"
        maxLength={40}
      />

      <ul className="divide-y divide-ink-700/70 rounded-xl border border-ink-700">
        {shown.map((member) => {
          const canKick =
            member.id !== guild.members.find((one) => one.role === 'owner')?.id &&
            member.id !== me?.id &&
            (isOwner || (isAdmin && member.role === 'member'));
          return (
            <li key={member.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <Avatar name={member.displayName} color={member.avatarColor} size={32} src={member.avatarUrl} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-slate-200">{member.displayName}</p>
                <p className="truncate text-[11px] text-slate-500">@{member.username}</p>
              </div>

              {isOwner && member.role !== 'owner' ? (
                <div className="flex gap-1">
                  <button
                    type="button"
                    disabled={busyId === member.id}
                    onClick={() => void setRole(member.id, 'admin')}
                    className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                      member.role === 'admin'
                        ? 'bg-tide-500/20 text-tide-200'
                        : 'border border-ink-600 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Admin
                  </button>
                  <button
                    type="button"
                    disabled={busyId === member.id}
                    onClick={() => void setRole(member.id, 'member')}
                    className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                      member.role === 'member'
                        ? 'bg-ink-650 text-slate-200'
                        : 'border border-ink-600 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Member
                  </button>
                </div>
              ) : (
                <span className="rounded-lg bg-ink-900/70 px-2 py-1 text-[11px] capitalize text-slate-500">
                  {member.role}
                </span>
              )}

              {isOwner && member.role !== 'owner' ? (
                <button
                  type="button"
                  disabled={busyId === member.id}
                  onClick={() => void transfer(member.id, member.displayName)}
                  title="Hand over the server"
                  className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:text-amber-200"
                >
                  <Crown size={13} />
                </button>
              ) : null}

              {canKick ? (
                <button
                  type="button"
                  disabled={busyId === member.id}
                  onClick={() => void kick(member.id, member.displayName)}
                  title="Remove from server"
                  className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300"
                >
                  <LogOut size={13} />
                </button>
              ) : null}

              {isOwner && madeRoles.length > 0 ? (
                <div className="flex w-full flex-wrap gap-1.5 pt-1">
                  {madeRoles.map((role) => {
                    const has = (member.roleIds ?? []).includes(role.id);
                    return (
                      <button
                        key={role.id}
                        type="button"
                        disabled={busyId === member.id}
                        onClick={() => void toggleRole(member, role)}
                        title={has ? `Take away ${role.name}` : `Give ${role.name}`}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition disabled:opacity-50 ${
                          has
                            ? 'border-transparent text-ink-900'
                            : 'border-ink-600 text-slate-400 hover:text-slate-200'
                        }`}
                        style={has ? { background: role.color } : undefined}
                      >
                        {role.name}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </li>
          );
        })}
        {shown.length === 0 ? (
          <li className="px-3 py-6 text-center text-sm text-slate-500">No member with that name.</li>
        ) : null}
      </ul>

      {!isOwner && !isAdmin ? (
        <p className="text-[11px] text-slate-500">Only the owner and admins can manage people here.</p>
      ) : null}
    </div>
  );
}

/* ----------------------------------------------------------------- invites */

function Invites({ guild }: { guild: Guild }) {
  const [invites, setInvites] = useState<{ code: string; uses: number; createdAt: number }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const canManage = guild.role === 'owner' || guild.role === 'admin';

  useEffect(() => {
    let alive = true;
    api
      .guildSettings(guild.id)
      .then((data) => {
        if (alive) setInvites(data.invites);
      })
      .catch(() => {
        if (alive) setInvites([]);
      });
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function rotate() {
    if (!window.confirm('Make a new code? The old one stops working at once.')) return;
    setBusy(true);
    try {
      const { code } = await api.rotateInvite(guild.id);
      setInvites([{ code, uses: 0, createdAt: Date.now() }]);
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild.id ? { ...entry, inviteCode: code } : entry,
        ),
      }));
      toast('New invite code made. The old one is dead.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make a code.', 'error');
    }
    setBusy(false);
  }

  async function revoke(code: string) {
    if (!window.confirm('Revoke this code? Anyone with the link cannot join with it.')) return;
    setBusy(true);
    try {
      await api.revokeInvite(guild.id, code);
      setInvites((list) => (list ?? []).filter((entry) => entry.code !== code));
      toast('Invite revoked.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not revoke it.', 'error');
    }
    setBusy(false);
  }

  async function copy(code: string) {
    const link = `${window.location.origin}/invite/${code}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(code);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      toast(link, 'info');
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-slate-400">
        Anyone with a link can join this server. Codes do not expire, so revoke one when it has
        gone too far.
      </p>

      {invites === null ? (
        <p className="text-sm text-slate-500">Loading invites…</p>
      ) : invites.length === 0 ? (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-4 text-sm text-slate-400">
          There is no live invite code.
          {canManage ? (
            <Button type="button" className="mt-3 w-full" disabled={busy} onClick={() => void rotate()}>
              Make an invite code
            </Button>
          ) : null}
        </div>
      ) : (
        <ul className="space-y-2">
          {invites.map((entry) => (
            <li key={entry.code} className="rounded-xl border border-ink-700 bg-ink-900/50 p-3">
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate text-sm text-slate-200">{entry.code}</code>
                <span className="shrink-0 text-[11px] text-slate-500">
                  {entry.uses} {entry.uses === 1 ? 'join' : 'joins'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Made {new Date(entry.createdAt).toLocaleDateString()}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void copy(entry.code)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:text-white"
                >
                  {copied === entry.code ? <Check size={13} /> : <Copy size={13} />}
                  {copied === entry.code ? 'Copied' : 'Copy link'}
                </button>
                {canManage ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void rotate()}
                      className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:text-white disabled:opacity-50"
                    >
                      Make new code
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void revoke(entry.code)}
                      className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-rose-300 transition hover:border-rose-500/40 disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="text-[11px] leading-relaxed text-slate-500">
        A member can still make a code from the invite dialog. Revoking here stops the old one.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ danger */

function Danger({ guild }: { guild: Guild }) {
  const [busy, setBusy] = useState(false);

  async function leave() {
    if (!window.confirm(`Leave ${guild.name}? You can rejoin with an invite.`)) return;
    setBusy(true);
    try {
      await api.leaveGuild(guild.id);
      removeGuild(guild.id);
      toast('You left the server.', 'info');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not leave.', 'error');
      setBusy(false);
    }
  }

  async function destroy() {
    if (!window.confirm(`Delete ${guild.name} for everyone? All channels and messages go. This cannot be undone.`)) {
      return;
    }
    setBusy(true);
    try {
      await api.deleteGuild(guild.id);
      removeGuild(guild.id);
      toast('Server deleted.', 'info');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete it.', 'error');
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-semibold text-slate-200">Leave this server</p>
        <p className="mt-1 text-xs text-slate-500">
          {guild.role === 'owner'
            ? 'The owner cannot leave. Hand the server to someone else first.'
            : 'Your messages stay. You need a new invite to come back.'}
        </p>
        <Button
          type="button"
          variant="ghost"
          className="mt-3"
          disabled={busy || guild.role === 'owner'}
          onClick={() => void leave()}
        >
          <LogOut size={15} /> Leave server
        </Button>
      </div>

      {guild.role === 'owner' ? (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-4">
          <p className="text-sm font-semibold text-rose-200">Delete this server</p>
          <p className="mt-1 text-xs leading-relaxed text-rose-200/70">
            Every channel, message, invite and role is removed for everyone. There is no undo and no
            export.
          </p>
          <Button type="button" variant="danger" className="mt-3" disabled={busy} onClick={() => void destroy()}>
            <Trash2 size={15} /> Delete {guild.name}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
