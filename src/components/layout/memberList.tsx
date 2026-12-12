import { useMemo, useState } from 'react';
import { Clock, Crown, Search, Shield } from 'lucide-react';
import { guildById, useApp } from '../../lib/store';
import { lastSeenLabel } from '../../lib/presence';
import { memberRoleColor } from '../../lib/roles';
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
  const menu = useContextMenu();
  const bigServer = (guild?.members.length ?? 0) > 8;
  const entriesFor = (member: GuildMember) =>
    userMenuEntries({ person: member, guild, currentUserId: me?.id ?? null });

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
                  onClick={() => {
                    // A long press opens the menu; its release must not also
                    // put a profile on top of that menu.
                    if (!menu.isOpen) openProfile(member, guild);
                  }}
                  onContextMenu={(event) => menu.openEvent(event, entriesFor(member))}
                  {...longPress((x, y) => menu.openAt(x, y, entriesFor(member)))}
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

      {menu.element}
    </aside>
  );
}
