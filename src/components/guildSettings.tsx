import { useEffect, useState, type FormEvent } from 'react';
import {
  Check,
  Copy,
  Crown,
  Hash,
  LogOut,
  Shield,
  Trash2,
  Users,
  Volume2,
} from 'lucide-react';
import { api } from '../lib/api';
import { removeGuild } from '../lib/chat';
import { closeModal, openModal, store, toast, useApp } from '../lib/store';
import type { Guild, Role } from '../lib/types';
import { Avatar, Banner, Button, Field, Modal, inputClass } from './ui';
import { PicturePicker } from './picture';

const COLORS = ['#3ee0bb', '#7c9cff', '#f7a3ff', '#ffb86b', '#ff7a8a', '#9fe870', '#8cd6ff', '#c6a4ff'];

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

export function GuildSettings() {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const [tab, setTab] = useState<Tab>('overview');

  if (!guild) return null;

  return (
    <Modal
      title="Server settings"
      subtitle={guild.name}
      onClose={closeModal}
      width="max-w-3xl"
    >
      <div className="flex flex-col gap-4 sm:flex-row">
        <nav className="flex shrink-0 gap-1 overflow-x-auto sm:w-40 sm:flex-col">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => setTab(entry.id)}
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

        <div className="min-w-0 flex-1">
          {tab === 'overview' ? <Overview guild={guild} /> : null}
          {tab === 'roles' ? <Roles guild={guild} /> : null}
          {tab === 'members' ? <Members guild={guild} /> : null}
          {tab === 'invites' ? <Invites guild={guild} /> : null}
          {tab === 'danger' ? <Danger guild={guild} /> : null}
        </div>
      </div>
    </Modal>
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

/* ------------------------------------------------------------------- roles */

function Roles({ guild }: { guild: Guild }) {
  const counts = guild.members.reduce(
    (total, member) => {
      total[member.role] += 1;
      return total;
    },
    { owner: 0, admin: 0, member: 0 } as Record<Role, number>,
  );

  return (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-slate-400">
        Cove has three roles. They are fixed, so the rules stay simple and no one can make a role
        that hides power.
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

      <p className="text-[11px] leading-relaxed text-slate-500">
        {guild.role === 'owner'
          ? 'Change a person’s role in the Members tab, or click them in the member list.'
          : 'Only the owner can change roles. Ask them if someone needs a different role.'}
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
