import { useEffect } from 'react';
import { Bell, MessageSquarePlus, Users, UsersRound } from 'lucide-react';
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

  return (
    <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-ink-800 bg-ink-850">
      <div className="flex items-center justify-between gap-2 border-b border-ink-800 px-4 py-3.5">
        <span className="font-display text-[0.95rem] font-semibold text-white">Direct messages</span>
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'hangouts' } })}
          className="rounded-lg p-1 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          title="Hangouts"
          aria-label="Hangouts"
        >
          <UsersRound size={17} />
        </button>
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'new-dm' } })}
          className="rounded-lg p-1 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          title="New message"
        >
          <MessageSquarePlus size={17} />
        </button>
      </div>

      <div className="px-2 pt-2">
        <button
          type="button"
          onClick={openFriends}
          className={`flex w-full items-center gap-2 rounded-lg px-2 py-[7px] text-left text-sm transition ${
            view === 'friends'
              ? 'bg-ink-700 text-white'
              : 'text-slate-300 hover:bg-ink-800/70 hover:text-white'
          }`}
        >
          <Users size={16} className="shrink-0 text-slate-400" />
          <span className="min-w-0 flex-1 truncate">Friends</span>
          {incoming > 0 ? (
            <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
              {incoming > 99 ? '99+' : incoming}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'inbox' } })}
          className="mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-[7px] text-left text-sm text-slate-300 transition hover:bg-ink-800/70 hover:text-white"
        >
          <Bell size={16} className="shrink-0 text-slate-400" />
          <span className="min-w-0 flex-1 truncate">Inbox</span>
          {inboxCount > 0 ? (
            <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
              {inboxCount > 99 ? '99+' : inboxCount}
            </span>
          ) : null}
        </button>
      </div>

      <div className="mt-3 flex-1 overflow-y-auto px-2 pb-3">
        <p className="mb-1 px-2 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
          Conversations
        </p>

        {dms.length === 0 ? (
          <p className="px-2 py-1 text-xs leading-relaxed text-slate-600">
            No conversations yet. Add a friend, then press the plus.
          </p>
        ) : (
          dms.map((entry) => {
            const active = entry.dm.id === activeDmId && view === 'dms';
            const status = shownPresence(presence, entry.dm.peer, me?.id);
            return (
              <button
                key={entry.dm.id}
                type="button"
                onClick={() => setActiveDm(entry.dm.id)}
                onPointerEnter={() => startDmPrefetch(entry.dm.id)}
                onPointerLeave={stopDmPrefetch}
                onFocus={() => startDmPrefetch(entry.dm.id)}
                onBlur={stopDmPrefetch}
                className={`group flex w-full items-center gap-2 rounded-lg px-2 py-[6px] text-left text-sm transition ${
                  active
                    ? 'bg-ink-700 text-white'
                    : entry.unread > 0
                      ? 'text-slate-100 hover:bg-ink-800'
                      : 'text-slate-400 hover:bg-ink-800/70 hover:text-slate-200'
                }`}
              >
                <Avatar
                  name={entry.dm.peer.displayName}
                  color={entry.dm.peer.avatarColor}
                  size={26}
                  status={status}
                  src={entry.dm.peer.avatarUrl}
                />
                <span
                  className={`min-w-0 flex-1 truncate ${entry.unread > 0 ? 'font-semibold' : ''}`}
                >
                  {entry.dm.peer.displayName}
                </span>
                {dmCalls[entry.dm.id] ? (
                  <span
                    className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-tide-400"
                    title="Calling you"
                  />
                ) : entry.unread > 0 ? (
                  <span className="rounded-full bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-ink-900">
                    {entry.unread > 99 ? '99+' : entry.unread}
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      <UserPanel />
    </aside>
  );
}
