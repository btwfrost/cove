import { ArrowLeft, Ban, Flag, HelpCircle, Phone, PhoneOff, Shield, UserPlus } from 'lucide-react';
import { lastSeenLabel, shownPresence } from '../../lib/presence';
import { openFriends, openModal, store, useApp } from '../../lib/store';
import type { DirectMessage, User } from '../../lib/types';
import { useNow } from '../../lib/useNow';
import { Avatar } from '../ui';
import { blockPerson } from '../layout/actions';
import { useContextMenu } from '../contextMenu';
import { openProfile, userMenuEntries } from '../userActions';
import { dmAvatarMember, dmMembersOf, dmTitle } from './shared';

/** The line under the name. A stale answer must not claim someone is online. */
function presenceLabel(
  status: User['status'] | undefined,
  seen: string | null,
  stale?: boolean,
): string {
  if (stale) return seen ?? 'Offline';
  if (status === 'online') return 'Online';
  if (status === 'idle') return 'Idle';
  if (status === 'dnd') return 'Do Not Disturb';
  return seen ?? 'Offline';
}

type Props = {
  dm: DirectMessage;
  status?: User['status'];
  lastSeen?: number;
  /** True when the presence comes from a kept answer, not a fresh one. */
  stale?: boolean;
  inCall: boolean;
  onToggleCall: () => void;
  /** Pending message requests have no call button until accepted. */
  hideCall?: boolean;
};

/** Name, presence and the call, group, friends and report buttons. */
export function DmHeader({ dm, status, lastSeen, stale, inCall, onToggleCall, hideCall }: Props) {
  const now = useNow();
  const serverOffset = useApp((state) => state.serverOffset);
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const me = useApp((state) => state.user);
  const presence = useApp((state) => state.presence);
  const menu = useContextMenu();
  const isGroup = Boolean(dm.isGroup);
  const peer = dm.peer;
  const title = dmTitle(dm, currentUserId);
  const members = dmMembersOf(dm, me);
  const face = isGroup ? dmAvatarMember(dm, currentUserId) : peer;
  const away = status === 'offline' || status === 'invisible';
  const seen = !isGroup && (away || stale) ? lastSeenLabel(lastSeen, now + serverOffset) : null;
  // Discord puts the presence line under the name, not the handle.
  const presenceLine = isGroup ? null : presenceLabel(status, seen, stale);
  const onlineCount = isGroup
    ? members.filter(
        (member) =>
          member.id !== currentUserId &&
          shownPresence(presence, member, currentUserId) === 'online',
      ).length
    : 0;
  const entries = () =>
    peer ? userMenuEntries({ person: peer, guild: null, currentUserId }) : [];
  const iconButton =
    'rounded p-1.5 text-ink-400 transition hover:bg-ink-700 hover:text-white';
  const openGroup = () => openModal({ kind: 'group-dm', dmId: dm.id });
  const openSafety = () => openModal({ kind: 'group-safety', dmId: dm.id });

  return (
    <header data-dm-header className="flex h-12 shrink-0 items-center gap-2 bg-ink-800 px-3 shadow-[0_1px_0_rgba(0,0,0,0.2)] sm:px-4">
      <button
        type="button"
        onClick={() => store.set({ mobile: 'channels' })}
        className="-ml-1 rounded p-1.5 text-ink-400 transition hover:bg-ink-700 hover:text-white md:hidden"
        aria-label="Back"
      >
        <ArrowLeft size={20} />
      </button>
      {isGroup || !peer ? (
        <button
          type="button"
          onClick={openGroup}
          className="flex min-w-0 items-center gap-2 rounded-[4px] text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
          aria-label="Open group details"
        >
          <Avatar
            name={title}
            color={face?.avatarColor ?? '#5865f2'}
            size={24}
            src={null}
          />
          <div className="min-w-0">
            <h1 className="truncate text-[15px] font-semibold leading-5 text-white">{title}</h1>
            <p className="truncate text-[11px] leading-4 text-ink-400">
              {isGroup ? (
                <>
                  {members.length} members
                  {onlineCount > 0 ? ` · ${onlineCount} online` : ''}
                </>
              ) : (
                'Direct message'
              )}
            </p>
          </div>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => openProfile(peer)}
          onContextMenu={(event) => menu.openEvent(event, entries())}
          className="flex min-w-0 items-center gap-2 rounded-[4px] text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
          aria-label={`Open ${peer.displayName}'s profile`}
        >
          <Avatar
            name={peer.displayName}
            color={peer.avatarColor}
            size={24}
            status={status}
            muted={stale}
            src={peer.avatarUrl}
          />
          <div className="min-w-0">
            <h1 className="truncate text-[15px] font-semibold leading-5 text-white">
              {peer.displayName}
            </h1>
            <p className="truncate text-[11px] leading-4 text-ink-400">{presenceLine}</p>
          </div>
        </button>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <a
          href="/support"
          className={`${iconButton} hidden sm:block`}
          aria-label="Help and support"
          title="Help and support"
        >
          <HelpCircle size={20} />
        </a>
        <button
          type="button"
          onClick={openFriends}
          className="hidden rounded px-2 py-1.5 text-[13px] font-medium text-ink-400 transition hover:bg-ink-700 hover:text-white sm:block"
        >
          Friends
        </button>
        {!hideCall ? (
          <button
            type="button"
            onClick={openGroup}
            title={isGroup ? 'Group settings' : 'Add people'}
            aria-label={isGroup ? 'Group settings' : 'Add people'}
            className={iconButton}
          >
            <UserPlus size={20} />
          </button>
        ) : null}
        {!hideCall ? (
          <button
            type="button"
            onClick={onToggleCall}
            title={inCall ? 'Leave call' : 'Call'}
            aria-label={inCall ? 'Leave call' : 'Call'}
            className={`rounded p-1.5 transition hover:bg-ink-700 ${
              inCall ? 'text-[#23a55a] hover:text-white' : 'text-ink-400 hover:text-white'
            }`}
          >
            {inCall ? <PhoneOff size={20} /> : <Phone size={20} />}
          </button>
        ) : null}
        {isGroup ? (
          <button
            type="button"
            onClick={openSafety}
            title="Group safety"
            aria-label="Group safety"
            className="rounded p-1.5 text-rose-300 transition hover:bg-rose-500/15 hover:text-rose-200"
          >
            <Shield size={20} />
          </button>
        ) : peer ? (
          <>
            <button
              type="button"
              onClick={() => void blockPerson(peer.id, peer.displayName)}
              className="hidden rounded p-1.5 text-ink-400 transition hover:bg-rose-500/15 hover:text-rose-300 sm:block"
              aria-label="Block this person"
              title="Block this person"
            >
              <Ban size={20} />
            </button>
            <button
              type="button"
              onClick={() =>
                openModal({
                  kind: 'report',
                  target: { userId: peer.id, label: `@${peer.username}` },
                })
              }
              className={`${iconButton} hidden sm:block`}
              aria-label="Report this person"
              title="Report this person"
            >
              <Flag size={20} />
            </button>
          </>
        ) : null}
      </div>
      {menu.element}
    </header>
  );
}
