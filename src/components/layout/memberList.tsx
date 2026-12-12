import { useMemo, useState } from 'react';
import {
  AtSign,
  Ban,
  Clock,
  Copy,
  Crown,
  Flag,
  Gavel,
  LogOut,
  MessageSquare,
  PanelRight,
  Search,
  Shield,
} from 'lucide-react';
import { guildById, openModal, toast, useApp } from '../../lib/store';
import { api } from '../../lib/api';
import { lastSeenLabel } from '../../lib/presence';
import { memberRoleColor } from '../../lib/roles';
import { useNow } from '../../lib/useNow';
import { useContextMenu, longPress, type MenuEntry } from '../contextMenu';
import type { GuildMember } from '../../lib/types';
import { Avatar, Banner, Button } from '../ui';
import { blockPerson, copyText, openDmWith } from './actions';
import { TIMEOUT_CHOICES } from '../guildSettings/shared';

/* --------------------------------------------------------------- members */

function UsersIcon() {
  return <PanelRight size={15} />;
}

export function MemberSidebar({ mobile = false }: { mobile?: boolean }) {
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const presence = useApp((state) => state.presence);
  const lastSeen = useApp((state) => state.lastSeenAt);
  const stale = useApp((state) => state.presenceStale);
  const serverOffset = useApp((state) => state.serverOffset);
  const now = useNow();
  const me = useApp((state) => state.user);
  const [openFor, setOpenFor] = useState<GuildMember | null>(null);
  const [query, setQuery] = useState('');
  const menu = useContextMenu();
  const bigServer = (guild?.members.length ?? 0) > 8;
  const myMember = guild?.members.find((member) => member.id === me?.id);
  const myPermissions = myMember?.permissions ?? [];
  const canTimeoutAny = guild?.role === 'owner' || guild?.role === 'admin' || myPermissions.includes('timeoutMembers');
  const canBanAny = guild?.role === 'owner' || guild?.role === 'admin' || myPermissions.includes('banMembers');
  const openKept = openFor ? Boolean(stale[openFor.id]) : false;
  const openSeen = openFor
    ? (presence[openFor.id] ?? 'offline') === 'offline' || openKept
      ? lastSeenLabel(lastSeen[openFor.id], now + serverOffset)
      : null
    : null;

  function memberEntries(member: GuildMember): MenuEntry[] {
    const self = member.id === me?.id;
    const entries: MenuEntry[] = [
      {
        kind: 'item',
        label: 'View profile',
        icon: <UsersIcon />,
        run: () => setOpenFor(member),
      },
    ];
    if (!self) {
      entries.push(
        {
          kind: 'item',
          label: 'Message',
          icon: <MessageSquare size={14} />,
          run: () => void openDmWith(member.id),
        },
        {
          kind: 'item',
          label: 'Mention',
          icon: <AtSign size={14} />,
          run: () => {
            // The composer in chat.tsx listens for this and puts the name in
            // the box, so a mention is one click, not a copy and a paste.
            window.dispatchEvent(
              new CustomEvent('cove:mention', { detail: { name: member.username } }),
            );
            toast('Mention added.', 'success');
          },
        },
        {
          kind: 'item',
          label: 'Report',
          icon: <Flag size={14} />,
          danger: true,
          run: () =>
            openModal({
              kind: 'report',
              target: { userId: member.id, label: `@${member.username}` },
            }),
        },
        {
          kind: 'item',
          label: 'Block',
          icon: <Ban size={14} />,
          danger: true,
          run: () => void blockPerson(member.id, member.displayName),
        },
      );
    }
    if (guild && !self && member.role !== 'owner' && (guild.role === 'owner' || member.role === 'member')) {
      if (canTimeoutAny) {
        const timedOut = (member.timeoutUntil ?? 0) > Date.now();
        entries.push({ kind: 'separator' });
        entries.push({
          kind: 'submenu',
          label: timedOut ? 'Change timeout' : 'Timeout',
          icon: <Clock size={14} />,
          entries: [
            ...TIMEOUT_CHOICES.map((choice) => ({
              kind: 'item' as const,
              label: choice.label,
              run: () => void timeoutMember(member, choice.minutes),
            })),
            ...(timedOut
              ? [
                  {
                    kind: 'item' as const,
                    label: 'Clear timeout',
                    run: () => void timeoutMember(member, 0),
                  },
                ]
              : []),
          ],
        });
      }
      if (canBanAny) {
        entries.push({
          kind: 'item',
          label: 'Ban from server',
          icon: <Gavel size={14} />,
          danger: true,
          run: () => void banMember(member),
        });
      }
    }
    entries.push({
      kind: 'item',
      label: 'Copy username',
      icon: <Copy size={14} />,
      run: () => void copyText(member.username, 'Username copied.'),
    });
    return entries;
  }

  async function timeoutMember(member: GuildMember, minutes: number) {
    if (!guild) return;
    try {
      await api.timeoutMember(guild.id, member.id, minutes);
      toast(
        minutes === 0
          ? `${member.displayName} can speak again.`
          : `${member.displayName} is timed out.`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not time them out.', 'error');
    }
  }

  async function banMember(member: GuildMember) {
    if (!guild) return;
    if (!window.confirm(`Ban ${member.displayName} from ${guild.name}? They cannot join again.`)) {
      return;
    }
    const reason = window.prompt('Why? This is optional and goes in the ban list.', '');
    if (reason === null) return;
    try {
      await api.banMember(guild.id, member.id, reason);
      toast(`${member.displayName} is banned.`, 'success');
      setOpenFor(null);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not ban them.', 'error');
    }
  }

  async function changeRole(member: GuildMember, role: 'admin' | 'member') {
    if (!guild) return;
    try {
      await api.setMemberRole(guild.id, member.id, role);
      toast(
        role === 'admin'
          ? `${member.displayName} is now an admin.`
          : `${member.displayName} is now a member.`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the role.', 'error');
    }
    setOpenFor(null);
  }

  async function removeMember(member: GuildMember) {
    if (!guild) return;
    try {
      await api.kickMember(guild.id, member.id);
      toast(`${member.displayName} was removed from the server.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not remove that member.', 'error');
    }
    setOpenFor(null);
  }

  async function giveServer(member: GuildMember) {
    if (!guild) return;
    try {
      await api.transferOwnership(guild.id, member.id);
      toast(`${member.displayName} now owns ${guild.name}.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not hand over the server.', 'error');
    }
    setOpenFor(null);
  }

  const groups = useMemo(() => {
    if (!guild) return [];
    const wanted = query.trim().toLowerCase();
    const online: typeof guild.members = [];
    const offline: typeof guild.members = [];
    for (const member of guild.members) {
      if (wanted) {
        const matches =
          member.displayName.toLowerCase().includes(wanted) ||
          member.username.toLowerCase().includes(wanted);
        if (!matches) continue;
      }
      const status = member.isBot ? 'online' : (presence[member.id] ?? 'offline');
      if (status === 'offline') offline.push(member);
      else online.push(member);
    }
    return [
      { label: `Online — ${online.length}`, members: online },
      { label: `Offline — ${offline.length}`, members: offline },
    ].filter((group) => group.members.length > 0);
  }, [guild, presence, query]);

  if (!guild) return null;

  return (
    <aside
      className={
        mobile
          ? 'flex h-full w-full flex-col overflow-y-auto bg-ink-850 px-3 py-4'
          : 'hidden h-full w-[236px] shrink-0 flex-col overflow-y-auto border-l border-white/[0.04] bg-ink-850 px-3 py-4 xl:flex'
      }
    >
      {bigServer ? (
        <div className="relative mb-3">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="Find a member"
            aria-label="Find a member"
            className="w-full rounded-lg border border-ink-700 bg-ink-900/60 py-1.5 pl-7 pr-2 text-xs text-slate-200 outline-none transition placeholder:text-slate-600 focus:border-tide-500/60"
          />
        </div>
      ) : null}

      {groups.length === 0 && query.trim() ? (
        <p className="px-1 text-xs text-slate-500">No one matches “{query.trim()}”.</p>
      ) : null}

      {groups.map((group) => (
        <div key={group.label} className="mb-4">
          <p className="mb-2 px-1 text-[0.65rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
            {group.label}
          </p>
          <div className="space-y-0.5">
            {group.members.map((member) => {
              const status = member.isBot ? 'online' : (presence[member.id] ?? 'offline');
              const kept = Boolean(stale[member.id]);
              const seen =
                status === 'offline' || kept
                  ? lastSeenLabel(lastSeen[member.id], now + serverOffset)
                  : null;
              const roleColor = memberRoleColor(guild, member);
              return (
                <button
                  key={member.id}
                  type="button"
                  onClick={() => setOpenFor(member)}
                  onContextMenu={(event) => menu.openEvent(event, memberEntries(member))}
                  {...longPress((x, y) => menu.openAt(x, y, memberEntries(member)))}
                  className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left transition hover:bg-ink-800"
                >
                  <Avatar
                    name={member.displayName}
                    color={member.avatarColor}
                    size={30}
                    status={status}
                    muted={kept}
                    src={member.avatarUrl}
                  />
                  <div className="min-w-0 flex-1">
                    <p
                      className={`truncate text-[0.82rem] font-medium ${
                        status === 'offline' ? 'text-slate-500' : roleColor ? '' : 'text-slate-200'
                      }`}
                      style={roleColor && status !== 'offline' ? { color: roleColor } : undefined}
                    >
                      {member.displayName}
                      {member.isBot ? (
                        <span className="ml-1 rounded bg-white/10 px-1 py-px align-middle text-[9px] font-bold tracking-wide text-slate-400">
                          BOT
                        </span>
                      ) : null}
                    </p>
                    {member.role !== 'member' ? (
                      <p className="flex items-center gap-1 text-[10px] text-slate-500">
                        {member.role === 'owner' ? <Crown size={10} /> : <Shield size={10} />}
                        {member.role === 'owner' ? 'Owner' : 'Admin'}
                      </p>
                    ) : null}
                    {(member.timeoutUntil ?? 0) > Date.now() ? (
                      <p className="flex items-center gap-1 text-[10px] text-amber-300/80">
                        <Clock size={10} /> Timed out
                      </p>
                    ) : null}
                    {seen ? <p className="truncate text-[10px] text-slate-600">{seen}</p> : null}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {openFor ? (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-ink-950/70 p-4"
          onClick={() => setOpenFor(null)}
        >
          <div
            className="w-full max-w-xs rounded-2xl border border-ink-700 bg-ink-850 p-4 shadow-panel"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="-m-4 mb-3 overflow-hidden rounded-t-2xl">
              <Banner src={openFor.bannerUrl} color={openFor.avatarColor} height={74} />
            </div>
            <div className="-mt-9 flex items-end gap-3">
              <span className="rounded-full ring-4 ring-ink-850">
                <Avatar
                  name={openFor.displayName}
                  color={openFor.avatarColor}
                  size={52}
                  status={presence[openFor.id] ?? 'offline'}
                  muted={openKept}
                  src={openFor.avatarUrl}
                />
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-100">{openFor.displayName}</p>
                <p className="truncate text-xs text-slate-500">
                  @{openFor.username} · {openFor.role === 'owner' ? 'Owner' : openFor.role === 'admin' ? 'Admin' : 'Member'}
                </p>
                {openSeen ? <p className="mt-1 text-[11px] text-slate-600">{openSeen}</p> : null}
              </div>
            </div>

            {openFor.bio ? (
              <p className="mt-3 rounded-xl border border-ink-700 bg-ink-900/50 p-2.5 text-xs leading-relaxed text-slate-400">
                {openFor.bio}
              </p>
            ) : null}

            <div className="mt-4 space-y-1.5">
              {openFor.id !== me?.id ? (
                <Button
                  variant="ghost"
                  className="w-full justify-start text-rose-300"
                  onClick={() => {
                    const person = openFor;
                    setOpenFor(null);
                    void blockPerson(person.id, person.displayName);
                  }}
                >
                  <Ban size={15} /> Block {openFor.displayName}
                </Button>
              ) : null}
              {guild.role === 'owner' && openFor.role === 'member' && !openFor.isBot ? (
                <Button variant="ghost" className="w-full justify-start" onClick={() => void changeRole(openFor, 'admin')}>
                  <Shield size={15} /> Make admin
                </Button>
              ) : null}
              {openFor.isBot ? (
                <p className="px-1 text-[11px] leading-relaxed text-slate-500">
                  Bots can send messages but cannot be admins or hold server roles.
                </p>
              ) : null}
              {guild.role === 'owner' && openFor.role === 'admin' ? (
                <Button variant="ghost" className="w-full justify-start" onClick={() => void changeRole(openFor, 'member')}>
                  <Shield size={15} /> Make member
                </Button>
              ) : null}
              {guild.role === 'owner' && openFor.role !== 'owner' && !openFor.isBot ? (
                <Button variant="ghost" className="w-full justify-start" onClick={() => void giveServer(openFor)}>
                  <Crown size={15} /> Hand over the server
                </Button>
              ) : null}
              {(guild.role === 'owner' && openFor.role !== 'owner') ||
              (guild.role === 'admin' && openFor.role === 'member') ? (
                <Button variant="ghost" className="w-full justify-start text-rose-300" onClick={() => void removeMember(openFor)}>
                  <LogOut size={15} /> Remove from server
                </Button>
              ) : null}
              {guild.role === 'member' || openFor.id === me?.id ? (
                <p className="px-1 text-[11px] leading-relaxed text-slate-500">
                  Only the owner and admins can change roles here.
                </p>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => setOpenFor(null)}
              className="mt-3 w-full rounded-lg border border-ink-700 py-2 text-xs text-slate-400 transition hover:text-slate-200"
            >
              Close
            </button>
          </div>
        </div>
      ) : null}
      {menu.element}
    </aside>
  );
}
