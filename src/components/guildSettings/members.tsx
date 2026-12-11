import { useState } from 'react';
import { Crown, LogOut } from 'lucide-react';
import { api } from '../../lib/api';
import { toast, useApp } from '../../lib/store';
import type { Guild, GuildMember, GuildRole } from '../../lib/types';
import { Avatar, inputClass } from '../ui';
import { BASE_ROLE_IDS, refreshGuild } from './shared';

/** Who is in the server, what base role they hold, and any made roles. */
export function Members({ guild }: { guild: Guild }) {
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
