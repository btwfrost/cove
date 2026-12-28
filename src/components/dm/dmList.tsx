import { useEffect, useState } from 'react';
import { Bell, Check, Plus, Users, UsersRound, X } from 'lucide-react';
import {
  dropLocalDms,
  incomingDmRequests,
  openFriends,
  refreshDms,
  setActiveDm,
  store,
  toast,
  unreadChannelRows,
  upsertDmSummary,
  useApp,
} from '../../lib/store';
import { api } from '../../lib/api';
import { prefetchDm } from '../../lib/chat';
import { markRecentDm } from '../../lib/dmList';
import type { DmInvite } from '../../lib/types';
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
  }, 60);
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
  const incomingRequestCount = useApp((state) => incomingDmRequests(state));
  const presence = useApp((state) => state.presence);
  const me = useApp((state) => state.user);
  const dmCalls = useApp((state) => state.dmCalls);
  const invitesVersion = useApp((state) => state.invitesVersion);
  const [invites, setInvites] = useState<DmInvite[]>([]);
  const [inviteBusy, setInviteBusy] = useState<string | null>(null);
  const pendingDms = dms.filter((entry) => entry.dm.requestState === 'pending');
  const incomingRequests = pendingDms.filter(
    (entry) => entry.dm.requestedBy && entry.dm.requestedBy !== me?.id,
  );
  const outgoingRequests = pendingDms.filter(
    (entry) => !entry.dm.requestedBy || entry.dm.requestedBy === me?.id,
  );
  const directDms = dms.filter((entry) => entry.dm.requestState !== 'pending');
  const unreadDms = directDms.reduce((total, entry) => total + (entry.unread > 0 ? 1 : 0), 0);
  const unreadChannels = useApp((state) => unreadChannelRows(state));
  const inboxCount = incoming + unreadDms + unreadChannels.length + incomingRequestCount;

  async function acceptRequest(dmId: string) {
    if (inviteBusy) return;
    setInviteBusy(dmId);
    try {
      const result = await api.acceptDmRequest(dmId);
      markRecentDm(result.dm.id);
      upsertDmSummary(result.dm, result.unread);
      setActiveDm(result.dm.id);
      toast('Message request accepted.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not accept the request.', 'error');
    }
    setInviteBusy(null);
  }

  async function declineRequest(dmId: string) {
    if (inviteBusy) return;
    setInviteBusy(dmId);
    try {
      await api.declineDmRequest(dmId);
      dropLocalDms([dmId]);
      toast('Message request declined.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not decline the request.', 'error');
    }
    setInviteBusy(null);
  }

  useEffect(() => {
    if (!store.get().dms.length) void refreshDms();
    return stopDmPrefetch;
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .dmInvites()
      .then((result) => {
        if (alive) setInvites(result.invites);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [me?.id, invitesVersion]);

  async function acceptInvite(invite: DmInvite) {
    if (inviteBusy) return;
    setInviteBusy(invite.id);
    try {
      const result = await api.acceptDmInvite(invite.id);
      setInvites((list) => list.filter((item) => item.id !== invite.id));
      markRecentDm(result.dm.id);
      upsertDmSummary(result.dm, result.unread);
      setActiveDm(result.dm.id);
      toast(`You joined ${invite.groupName ?? 'the group'}.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not join the group.', 'error');
    }
    setInviteBusy(null);
  }

  async function declineInvite(invite: DmInvite) {
    if (inviteBusy) return;
    setInviteBusy(invite.id);
    try {
      await api.declineDmInvite(invite.id);
      setInvites((list) => list.filter((item) => item.id !== invite.id));
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not decline the invitation.', 'error');
    }
    setInviteBusy(null);
  }

  const navRow =
    'flex h-10 w-full items-center gap-3 rounded-[4px] px-2 text-left text-[15px] font-medium transition';

  return (
    <aside data-channel-sidebar className="flex h-full min-w-0 flex-1 flex-col bg-ink-850 md:w-[240px] md:flex-none">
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
        {invites.length > 0 ? (
          <div className="mb-3">
            <p className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
              Group invitations
            </p>
            <div className="space-y-1">
              {invites.map((invite) => (
                <div
                  key={invite.id}
                  className="rounded-[4px] border border-ink-700 bg-ink-900/50 px-2 py-2"
                >
                  <div className="flex items-center gap-2">
                    <Avatar
                      name={invite.groupName ?? invite.inviter?.displayName ?? 'Group'}
                      color={invite.inviter?.avatarColor ?? '#5865f2'}
                      size={26}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-white">
                        {invite.groupName ?? 'Group message'}
                      </p>
                      <p className="truncate text-[10px] text-slate-500">
                        {invite.inviter?.displayName ?? 'Someone'} invited you
                      </p>
                    </div>
                  </div>
                  <div className="mt-1.5 flex gap-1.5">
                    <button
                      type="button"
                      disabled={inviteBusy === invite.id}
                      onClick={() => void acceptInvite(invite)}
                      aria-label={`Accept invite to ${invite.groupName ?? 'group'}`}
                      className="flex flex-1 items-center justify-center gap-1 rounded-[4px] bg-tide-400 px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-tide-500 disabled:opacity-50"
                    >
                      <Check size={11} /> Accept
                    </button>
                    <button
                      type="button"
                      disabled={inviteBusy === invite.id}
                      onClick={() => void declineInvite(invite)}
                      aria-label={`Decline invite to ${invite.groupName ?? 'group'}`}
                      className="flex flex-1 items-center justify-center gap-1 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                    >
                      <X size={11} /> Decline
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {incomingRequests.length + outgoingRequests.length > 0 ? (
          <div className="mb-3">
            <p className="mb-1 flex items-center gap-1.5 px-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
              Message requests
              {incomingRequestCount > 0 ? (
                <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 text-center text-[10px] font-bold leading-4 text-white">
                  {incomingRequestCount > 99 ? '99+' : incomingRequestCount}
                </span>
              ) : null}
            </p>
            <div className="space-y-[2px]">
              {[...incomingRequests, ...outgoingRequests].map((entry) => {
                const dm = entry.dm;
                const incomingReq = Boolean(dm.requestedBy && dm.requestedBy !== me?.id);
                const title = dmTitle(dm, me?.id);
                const face = dm.peer;
                const active = dm.id === activeDmId && view === 'dms';
                return (
                  <div
                    key={dm.id}
                    className={`flex items-center gap-1 rounded-[4px] pr-1 transition ${
                      active ? 'bg-ink-700' : 'hover:bg-ink-750/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveDm(dm.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-[4px] px-2 py-1.5 text-left"
                    >
                      <Avatar
                        name={title}
                        color={face?.avatarColor ?? '#5865f2'}
                        size={28}
                        src={face?.avatarUrl ?? null}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-slate-200">
                          {title}
                        </span>
                        <span className="block truncate text-[10px] text-ink-500">
                          {incomingReq ? 'Message request' : 'Request sent'}
                        </span>
                      </span>
                    </button>
                    {incomingReq ? (
                      <div className="flex shrink-0 gap-0.5">
                        <button
                          type="button"
                          disabled={inviteBusy === dm.id}
                          onClick={() => void acceptRequest(dm.id)}
                          title={`Accept request from ${title}`}
                          aria-label={`Accept request from ${title}`}
                          className="rounded p-1 text-tide-300 transition hover:bg-tide-500/20 disabled:opacity-40"
                        >
                          <Check size={14} />
                        </button>
                        <button
                          type="button"
                          disabled={inviteBusy === dm.id}
                          onClick={() => void declineRequest(dm.id)}
                          title={`Decline request from ${title}`}
                          aria-label={`Decline request from ${title}`}
                          className="rounded p-1 text-ink-400 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        <p className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
          Direct messages
        </p>

        {directDms.length === 0 ? (
          <p className="px-2 py-1 text-[13px] leading-relaxed text-ink-500">
            No conversations yet. Add a friend, then start a new message.
          </p>
        ) : (
          <div className="space-y-[2px]">
            {directDms.map((entry) => {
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
                  onPointerDown={() => prefetchDm(entry.dm.id)}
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
