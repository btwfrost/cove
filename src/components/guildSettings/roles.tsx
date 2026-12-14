import { useState } from 'react';
import { ArrowDown, ArrowUp, Crown, Pencil, Plus, Shield, Trash2, Users } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import type { Guild, GuildRole, PermissionName, Role } from '../../lib/types';
import { Button, inputClass } from '../ui';
import {
  BASE_ROLE_IDS,
  COLORS,
  MADE_ROLE_PERMISSIONS,
  PERMISSION_LABEL,
  ROLE_ROWS,
  refreshGuild,
} from './shared';

/** Base roles, what each one may do, and the made roles the owner can hand out. */
export function Roles({ guild }: { guild: Guild }) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [name, setName] = useState('');
  const [color, setColor] = useState(COLORS[2]);
  const [perms, setPerms] = useState<PermissionName[]>([]);
  const [busy, setBusy] = useState(false);
  const [hoistBusy, setHoistBusy] = useState<string | null>(null);
  // A click moves the switch at once. The server answer clears the override.
  const [hoistChoice, setHoistChoice] = useState<Record<string, boolean>>({});

  const counts = guild.members.reduce(
    (total, member) => {
      total[member.role] += 1;
      return total;
    },
    { owner: 0, admin: 0, member: 0 } as Record<Role, number>,
  );

  const isOwner = guild.role === 'owner';
  const made = (guild.roles ?? [])
    .filter((role) => !BASE_ROLE_IDS.includes(role.id))
    .sort((a, b) => b.position - a.position);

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

  /** Moves a role one place. The top role groups first and sets name colour. */
  async function moveRole(role: GuildRole, step: -1 | 1) {
    if (busy) return;
    const index = made.findIndex((entry) => entry.id === role.id);
    const other = index + step;
    if (index < 0 || other < 0 || other >= made.length) return;
    const ids = made.map((entry) => entry.id);
    [ids[index], ids[other]] = [ids[other], ids[index]];
    setBusy(true);
    try {
      await api.reorderRoles(guild.id, ids);
      await refreshGuild(guild.id);
      toast('Role order saved.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not move that role.', 'error');
    }
    setBusy(false);
  }

  /** Turns the member-list group for one role on or off. */
  async function toggleHoist(role: GuildRole) {
    if (hoistBusy) return;
    const next = !(hoistChoice[role.id] ?? Boolean(role.hoist));
    setHoistChoice((map) => ({ ...map, [role.id]: next }));
    setHoistBusy(role.id);
    try {
      await api.updateRole(guild.id, role.id, { hoist: next });
      await refreshGuild(guild.id);
      setHoistChoice((map) => {
        const copy = { ...map };
        delete copy[role.id];
        return copy;
      });
      toast(
        next ? `${role.name} shows on its own.` : `${role.name} is back in its base group.`,
        'success',
      );
    } catch (error) {
      setHoistChoice((map) => ({ ...map, [role.id]: !next }));
      toast(error instanceof Error ? error.message : 'Could not change that switch.', 'error');
    }
    setHoistBusy(null);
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
          {made.map((role, index) => (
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
                      onClick={() => void moveRole(role, -1)}
                      disabled={busy || index === 0}
                      title="Move up in the member list"
                      aria-label={`Move ${role.name} up`}
                      className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:text-slate-200 disabled:opacity-30"
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void moveRole(role, 1)}
                      disabled={busy || index === made.length - 1}
                      title="Move down in the member list"
                      aria-label={`Move ${role.name} down`}
                      className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:text-slate-200 disabled:opacity-30"
                    >
                      <ArrowDown size={12} />
                    </button>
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
              <label
                className="mt-2 flex items-center gap-2 text-[11px] text-slate-400"
                title="Show this role as its own group in the member list."
              >
                <input
                  type="checkbox"
                  checked={hoistChoice[role.id] ?? Boolean(role.hoist)}
                  disabled={!isOwner || hoistBusy === role.id}
                  onChange={() => void toggleHoist(role)}
                  className="h-3.5 w-3.5 accent-tide-400"
                />
                Show separately
                {hoistBusy === role.id ? (
                  <span className="text-[10px] text-slate-500">Saving…</span>
                ) : null}
              </label>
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
            ? 'Made roles cannot give away the server: they never include managing the server or removing people. Hand them out in the Members tab. A role with “Show separately” gets its own group in the member list; the top such role groups first, and its colour wins.'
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
