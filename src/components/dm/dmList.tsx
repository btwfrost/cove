import { useEffect } from 'react';
import { Bell, Plus, Users, UsersRound } from 'lucide-react';
import {
  openFriends,
  refreshDms,
  setActiveDm,
  store,
  unreadChannelRows,
  useApp,
} from '../../lib/store';
import { prefetchDm } from '../../lib/chat';
import { Avatar } from '../ui';
import { shownPresence } from '../../lib/presence';
import { UserPanel } from '../panels';
import { dmAvatarMember, dmTitle } from './shared';

// One row is hovered at a time, so one shared timer is enough. A short hover
// starts the read before the click; a sweep across the list starts nothing.
let dmPrefetchTimer: number | null = null;
let dmPrefetchId: string | null = null;
function startDmPrefetch(dmId: string) {
  if (dmPrefetchTimer && dmPrefetchId === dmId) return;
  stopDmPrefetch();
  dmPrefetchId = dmId;
  dmPrefetchTimer = window.setTimeout(() => {
    const target = dmPrefetchId;
    dmPrefetchTimer = null;
    dmPrefetchId = null;
    if (target) prefetchDm(target);
  }, 120);
}
function stopDmPrefetch() {
  if (dmPrefetchTimer) window.clearTimeout(dmPrefetchTimer);
  dmPrefetchTimer = null;
  dmPrefetchId = null;
}

/** The left column of the direct-message view: friends, conversations, you. */
export function DmSidebar() {
  const dms = useApp((state) => state.dms);
  const activeDmId = useApp((state) => state.activeDmId);
  const view = useApp((state) => state.view);
  const incoming = useApp((state) => state.friends?.incoming.length ?? 0);
  const presence = useApp((state) => state.presence);
  const me = useApp((state) => state.user);
  const dmCalls = useApp((state) => state.dmCalls);
  const unreadDms = dms.reduce((total, entry) => total + (entry.unread > 0 ? 1 : 0), 0);
  const unreadChannels = useApp((state) => unreadChannelRows(state));
  const inboxCount = incoming + unreadDms + unreadChannels.length;

  useEffect(() => {
    if (!store.get().dms.length) void refreshDms();
    return stopDmPrefetch;
  }, []);

  const navRow =
    'flex h-10 w-full items-center gap-3 rounded-[4px] px-2 text-left text-[15px] font-medium transition';

  return (
    <aside className="flex h-full min-w-0 flex-1 flex-col bg-ink-850 md:w-[240px] md:flex-none">
      <div className="shrink-0 p-2">
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'new-dm' } })}
          title="New message"
          aria-label="New message"
          className="flex h-9 w-full items-center gap-2 rounded-[4px] bg-ink-900 px-2.5 text-left text-[13px] font-medium text-ink-500 transition hover:bg-[#1a1b1e] hover:text-[#dbdee1]"
        >
          <span className="min-w-0 flex-1 truncate">Find or start a conversation</span>
          <Plus size={16} className="shrink-0 text-ink-400" />
        </button>
      </div>

      <div className="shrink-0 space-y-[2px] px-2">
        <button
          type="button"
          onClick={openFriends}
          className={`${navRow} ${
            view === 'friends'
              ? 'bg-ink-700 text-white'
              : 'text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]'
          }`}
        >
          <Users size={20} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Friends</span>
          {incoming > 0 ? (
            <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 text-center text-[11px] font-bold leading-4 text-white">
              {incoming > 99 ? '99+' : incoming}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'inbox' } })}
          className={`${navRow} text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]`}
        >
          <Bell size={20} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Inbox</span>
          {inboxCount > 0 ? (
            <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 text-center text-[11px] font-bold leading-4 text-white">
              {inboxCount > 99 ? '99+' : inboxCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'hangouts' } })}
          title="Hangouts"
          className={`${navRow} text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]`}
        >
          <UsersRound size={20} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Hangouts</span>
        </button>
      </div>

      <div className="mt-4 flex-1 overflow-y-auto px-2 pb-3">
        <p className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
          Direct messages
        </p>

        {dms.length === 0 ? (
          <p className="px-2 py-1 text-[13px] leading-relaxed text-ink-500">
            No conversations yet. Add a friend, then start a new message.
          </p>
        ) : (
          <div className="space-y-[2px]">
            {dms.map((entry) => {
              const active = entry.dm.id === activeDmId && view === 'dms';
              const dm = entry.dm;
              const isGroup = Boolean(dm.isGroup);
              const title = dmTitle(dm, me?.id);
              const face = isGroup ? dmAvatarMember(dm, me?.id) : dm.peer;
              const groupOnline =
                isGroup &&
                (dm.members ?? []).some(
                  (member) =>
                    member.id !== me?.id && shownPresence(presence, member, me?.id) === 'online',
                );
              const status = isGroup
                ? groupOnline
                  ? 'online'
                  : undefined
                : dm.peer
                  ? shownPresence(presence, dm.peer, me?.id)
                  : undefined;
              return (
                <button
                  key={entry.dm.id}
                  type="button"
                  onClick={() => setActiveDm(entry.dm.id)}
                  onPointerEnter={() => startDmPrefetch(entry.dm.id)}
                  onPointerLeave={stopDmPrefetch}
                  onFocus={() => startDmPrefetch(entry.dm.id)}
                  onBlur={stopDmPrefetch}
                  className={`group flex h-[42px] w-full items-center gap-3 rounded-[4px] px-2 text-left text-[15px] transition ${
                    active
                      ? 'bg-ink-700 font-medium text-white'
                      : entry.unread > 0
                        ? 'font-medium text-white hover:bg-ink-750/60'
                        : 'font-medium text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]'
                  }`}
                >
                  <Avatar
                    name={title}
                    color={face?.avatarColor ?? '#5865f2'}
                    size={32}
                    status={status}
                    src={isGroup ? null : (face?.avatarUrl ?? null)}
                  />
                  <span className="min-w-0 flex-1 truncate">{title}</span>
                  {dmCalls[entry.dm.id] ? (
                    <span
                      className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-[#23a55a]"
                      title="Calling you"
                    />
                  ) : entry.unread > 0 ? (
                    <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 text-center text-[11px] font-bold leading-4 text-white">
                      {entry.unread > 99 ? '99+' : entry.unread}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <UserPanel />
    </aside>
  );
}
