import { ArrowLeft, Ban, Flag, HelpCircle, Phone, PhoneOff } from 'lucide-react';
import { lastSeenLabel } from '../../lib/presence';
import { openFriends, openModal, store, useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { useNow } from '../../lib/useNow';
import { Avatar } from '../ui';
import { blockPerson } from '../layout/actions';
import { useContextMenu } from '../contextMenu';
import { openProfile, userMenuEntries } from '../userActions';

type Props = {
  peer: User;
  status: User['status'];
  lastSeen?: number;
  /** True when the presence comes from a kept answer, not a fresh one. */
  stale?: boolean;
  inCall: boolean;
  onToggleCall: () => void;
};

/** Name, presence and the call, friends and report buttons. */
export function DmHeader({ peer, status, lastSeen, stale, inCall, onToggleCall }: Props) {
  const now = useNow();
  const serverOffset = useApp((state) => state.serverOffset);
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const menu = useContextMenu();
  const away = status === 'offline' || status === 'invisible';
  const seen = away || stale ? lastSeenLabel(lastSeen, now + serverOffset) : null;
  const entries = () =>
    userMenuEntries({ person: peer, guild: null, currentUserId });
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink-700/80 px-3 sm:px-4">
      <button
        type="button"
        onClick={() => store.set({ mobile: 'channels' })}
        className="-ml-1 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white md:hidden"
        aria-label="Back"
      >
        <ArrowLeft size={18} />
      </button>
      <button
        type="button"
        onClick={() => openProfile(peer)}
        onContextMenu={(event) => menu.openEvent(event, entries())}
        className="flex min-w-0 items-center gap-2 rounded-lg text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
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
          <h1 className="truncate text-[0.95rem] font-semibold text-white">{peer.displayName}</h1>
          <p className="truncate text-[11px] text-slate-500">
            @{peer.username}
            {seen ? ` · ${seen}` : ''}
          </p>
        </div>
      </button>
      <div className="ml-auto flex items-center gap-1">
        <a
          href="/support"
          className="rounded-lg p-1.5 text-slate-500 transition hover:bg-ink-700 hover:text-slate-200"
          aria-label="Help and support"
          title="Help and support"
        >
          <HelpCircle size={14} />
        </a>
        <button
          type="button"
          onClick={openFriends}
          className="rounded-lg px-2 py-1.5 text-xs text-slate-500 transition hover:bg-ink-700 hover:text-slate-200"
        >
          Friends
        </button>
        <button
          type="button"
          onClick={onToggleCall}
          title={inCall ? 'Leave call' : 'Call'}
          aria-label={inCall ? 'Leave call' : 'Call'}
          className={`rounded-lg p-1.5 transition ${
            inCall
              ? 'text-tide-300 hover:bg-tide-500/10'
              : 'text-slate-500 hover:bg-ink-700 hover:text-slate-200'
          }`}
        >
          {inCall ? <PhoneOff size={14} /> : <Phone size={14} />}
        </button>
        <button
          type="button"
          onClick={() => void blockPerson(peer.id, peer.displayName)}
          className="rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/10 hover:text-rose-300"
          aria-label="Block this person"
          title="Block this person"
        >
          <Ban size={14} />
        </button>
        <button
          type="button"
          onClick={() =>
            openModal({
              kind: 'report',
              target: { userId: peer.id, label: `@${peer.username}` },
            })
          }
          className="rounded-lg p-1.5 text-slate-500 transition hover:bg-ink-700 hover:text-slate-200"
          aria-label="Report this person"
          title="Report this person"
        >
          <Flag size={14} />
        </button>
      </div>
      {menu.element}
    </header>
  );
}
