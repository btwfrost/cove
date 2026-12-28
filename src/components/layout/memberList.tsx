import { useEffect, useMemo, useState } from 'react';
import { BadgeCheck, ChevronDown, ChevronRight, Clock, Search } from 'lucide-react';
import { guildById, useApp } from '../../lib/store';
import { lastSeenLabel } from '../../lib/presence';
import { memberRoleColor, memberRoles } from '../../lib/roles';
import { BASE_ROLE_IDS } from '../guildSettings/shared';
import { customStatusLabel } from '../../lib/customStatus';
import { useNow } from '../../lib/useNow';
import { useContextMenu, longPress } from '../contextMenu';
import type { GuildMember } from '../../lib/types';
import { Avatar } from '../ui';
import { openProfile, userMenuEntries } from '../userActions';

/* --------------------------------------------------------------- members */

export function MemberSidebar({ mobile = false }: { mobile?: boolean }) {
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const presence = useApp((state) => state.presence);
  const lastSeen = useApp((state) => state.lastSeenAt);
  const stale = useApp((state) => state.presenceStale);
  const serverOffset = useApp((state) => state.serverOffset);
  const now = useNow();
  const me = useApp((state) => state.user);
  const [query, setQuery] = useState('');
  // Folded groups stay folded for this server, on this device.
  const [closed, setClosed] = useState<string[]>([]);
  const menu = useContextMenu();
  const bigServer = (guild?.members.length ?? 0) > 8;
  const groupKey = guild?.id ? `cove:member-groups:${guild.id}` : '';

  useEffect(() => {
    if (!groupKey) return;
    try {
      const saved = JSON.parse(window.localStorage.getItem(groupKey) ?? '[]');
      setClosed(
        Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [],
      );
    } catch {
      setClosed([]);
    }
  }, [groupKey]);

  function toggleGroup(key: string) {
    setClosed((list) => {
      const next = list.includes(key) ? list.filter((one) => one !== key) : [...list, key];
      try {
        window.localStorage.setItem(groupKey, JSON.stringify(next));
      } catch {
        /* a full or blocked storage just forgets the fold */
      }
      return next;
    });
  }
  const entriesFor = (member: GuildMember) =>
    userMenuEntries({ person: member, guild, currentUserId: me?.id ?? null });

  const groups = useMemo(() => {
    if (!guild) return [];
    type Group = { key: string; label: string; color: string | null; members: GuildMember[] };
    const wanted = query.trim().toLowerCase();
    const madeRoles = (guild.roles ?? [])
      .filter((role) => !BASE_ROLE_IDS.includes(role.id))
      .sort((a, b) => b.position - a.position);
    const buckets = new Map<string, Group>();

    function add(key: string, label: string, color: string | null, member: GuildMember) {
      const group = buckets.get(key) ?? { key, label, color, members: [] };
      group.members.push(member);
      buckets.set(key, group);
    }

    const offline = (member: GuildMember) =>
      !member.isBot && (presence[member.id] ?? 'offline') === 'offline';

    for (const member of guild.members) {
      if (wanted) {
        const matches =
          member.displayName.toLowerCase().includes(wanted) ||
          member.username.toLowerCase().includes(wanted) ||
          customStatusLabel(member.customStatus).toLowerCase().includes(wanted);
        if (!matches) continue;
      }
      // Discord puts each person under their highest made role. People who are
      // offline sit together at the end. A search keeps every match under its
      // role, so an answer is easy to find.
      if (!wanted && offline(member)) {
        add('base:offline', 'Offline', null, member);
        continue;
      }
      // Only a role with "Show separately" makes a group. A person still keeps
      // the colour of their highest role when no role makes a group.
      const shown = memberRoles(guild, member).find((role) => role.hoist);
      if (shown) add(`role:${shown.id}`, shown.name, shown.color, member);
      else if (member.role === 'owner') add('base:owner', 'Owner', null, member);
      else if (member.role === 'admin') add('base:admin', 'Admin', null, member);
      else if (member.isBot) add('base:bots', 'Bots', null, member);
      else add('base:members', 'Members', null, member);
    }

    const order = [
      ...madeRoles.map((role) => `role:${role.id}`),
      'base:owner',
      'base:admin',
      'base:members',
      'base:bots',
      'base:offline',
    ];
    const out: Group[] = [];
    for (const key of order) {
      const group = buckets.get(key);
      if (!group) continue;
      group.members.sort((a, b) => {
        const aOnline = a.isBot || (presence[a.id] ?? 'offline') !== 'offline';
        const bOnline = b.isBot || (presence[b.id] ?? 'offline') !== 'offline';
        if (aOnline !== bOnline) return aOnline ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      });
      group.label = `${group.label} — ${group.members.length}`;
      out.push(group);
    }
    return out;
  }, [guild, presence, query]);

  if (!guild) return null;

  return (
    <aside
      data-member-list
      className={
        mobile
          ? 'flex h-full w-full flex-col overflow-y-auto bg-ink-850 px-2 py-4'
          : 'hidden h-full w-[240px] shrink-0 flex-col overflow-y-auto bg-ink-850 px-2 py-4 xl:flex'
      }
    >
      {bigServer ? (
        <div className="relative mb-3">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-500" />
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
            className="w-full rounded-[3px] border-0 bg-ink-900 py-1.5 pl-7 pr-2 text-[13px] text-[#dbdee1] outline-none transition placeholder:text-ink-500 focus:ring-1 focus:ring-tide-400"
          />
        </div>
      ) : null}

      {groups.length === 0 && query.trim() ? (
        <p className="px-2 text-[13px] text-ink-400">No one matches “{query.trim()}”.</p>
      ) : null}

      {groups.map((group) => {
        const folded = closed.includes(group.key);
        return (
        <div key={group.key} className="mb-5">
          <button
            type="button"
            onClick={() => toggleGroup(group.key)}
            aria-expanded={!folded}
            title={folded ? `Show ${group.label}` : `Hide ${group.label}`}
            className="mb-0.5 flex h-7 w-full items-center gap-1 rounded-[4px] px-2 text-left text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400 transition hover:text-[#dbdee1]"
          >
            {folded ? (
              <ChevronRight size={12} className="shrink-0" />
            ) : (
              <ChevronDown size={12} className="shrink-0" />
            )}
            {group.color ? (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ background: group.color }}
              />
            ) : null}
            <span className="min-w-0 flex-1 truncate">{group.label}</span>
          </button>
          {folded ? null : (
          <div className="space-y-[1px]">
            {group.members.map((member) => {
              const status = member.isBot ? 'online' : (presence[member.id] ?? 'offline');
              const kept = Boolean(stale[member.id]);
              const seen =
                status === 'offline' || kept
                  ? lastSeenLabel(lastSeen[member.id], now + serverOffset)
                  : null;
              const roleColor = memberRoleColor(guild, member);
              const customStatus = customStatusLabel(member.customStatus);
              return (
                <button
                  key={member.id}
                  type="button"
                  onClick={() => {
                    // A long press opens the menu; its release must not also
                    // put a profile on top of that menu.
                    if (!menu.isOpen) openProfile(member, guild);
                  }}
                  onContextMenu={(event) => menu.openEvent(event, entriesFor(member))}
                  {...longPress((x, y) => menu.openAt(x, y, entriesFor(member)))}
                  className={`group flex w-full items-center gap-3 rounded-[4px] px-2 py-[5px] text-left transition hover:bg-[#35373c] ${
                    status === 'offline' ? 'opacity-40 hover:opacity-100' : ''
                  }`}
                >
                  <Avatar
                    name={member.displayName}
                    color={member.avatarColor}
                    size={32}
                    status={status}
                    muted={kept}
                    src={member.avatarUrl}
                  />
                  <div className="min-w-0 flex-1">
                    <p
                      className={`truncate text-[15px] font-medium leading-5 ${
                        status === 'offline' ? 'text-[#dbdee1]' : roleColor ? '' : 'text-[#dbdee1]'
                      }`}
                      style={roleColor && status !== 'offline' ? { color: roleColor } : undefined}
                    >
                      {member.displayName}
                      {member.isBot ? (
                        <span className="ml-1 inline-flex items-center gap-0.5 rounded bg-tide-400 px-1 py-0.5 align-middle text-[10px] font-semibold uppercase leading-none text-white">
                          <BadgeCheck size={9} strokeWidth={2.5} /> BOT
                        </span>
                      ) : null}
                    </p>
                    {customStatus ? (
                      <p className="truncate text-[11px] leading-4 text-[#b5bac1]" title={customStatus}>
                        {customStatus}
                      </p>
                    ) : null}
                    {(member.timeoutUntil ?? 0) > Date.now() ? (
                      <p className="flex items-center gap-1 text-[11px] text-amber-300/80">
                        <Clock size={10} /> Timed out
                      </p>
                    ) : null}
                    {seen ? <p className="truncate text-[11px] text-ink-500">{seen}</p> : null}
                  </div>
                </button>
              );
            })}
          </div>
          )}
        </div>
        );
      })}

      {menu.element}
    </aside>
  );
}
