import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Ban,
  Check,
  MessageSquare,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import { refreshFriends, store, toast, useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { Avatar } from '../ui';
import { blockPerson } from '../layout/actions';
import { acceptFriendRequest, openProfile, removeFriendLink } from '../userActions';
import { startDm } from './shared';
import { shownPresence } from '../../lib/presence';

type Tab = 'all' | 'online' | 'pending' | 'add';

/** Friends: everyone, who is online, requests and the add form. */
export function FriendsView() {
  const friends = useApp((state) => state.friends);
  const presence = useApp((state) => state.presence);
  const me = useApp((state) => state.user);
  const [tab, setTab] = useState<Tab>('all');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const incoming = friends?.incoming.length ?? 0;

  useEffect(() => {
    void refreshFriends();
  }, []);

  const statusOf = (user: User) => shownPresence(presence, user, me?.id);
  const statusText = (user: User) => {
    const status = statusOf(user);
    if (status === 'online') return 'Online';
    if (status === 'idle') return 'Idle';
    if (status === 'dnd') return 'Do Not Disturb';
    return 'Offline';
  };
  const all = friends?.friends ?? [];
  const online = all.filter((user) => {
    const status = statusOf(user);
    return status !== 'offline' && status !== 'invisible';
  });
  const offline = all.filter((user) => !online.includes(user));

  async function addFriend(event: React.FormEvent) {
    event.preventDefault();
    const name = handle.trim().replace(/^@/, '');
    if (!name || busy) return;
    setBusy(true);
    try {
      await api.requestFriend(name);
      setHandle('');
      toast('Friend request sent.', 'success');
      await refreshFriends();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send that request.', 'error');
    }
    setBusy(false);
  }

  const tabs: { key: Tab; label: string; badge?: number }[] = [
    { key: 'online', label: 'Online' },
    { key: 'all', label: 'All' },
    { key: 'pending', label: 'Pending', badge: incoming },
    { key: 'add', label: 'Add Friend' },
  ];

  const actionButton =
    'flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ink-750 text-[#b5bac1] transition hover:bg-ink-650 hover:text-white';

  function renderFriend(user: User) {
    return (
      <div
        key={user.id}
        className="flex items-center gap-3 border-t border-[#3f4147] py-2.5 first:border-t-0"
      >
        <button
          type="button"
          onClick={() => openProfile(user)}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-[4px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
          aria-label={`Open ${user.displayName}'s profile`}
        >
          <Avatar
            name={user.displayName}
            color={user.avatarColor}
            size={32}
            status={statusOf(user)}
            src={user.avatarUrl}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-medium leading-5 text-white">
              {user.displayName}
            </p>
            <p className="truncate text-[13px] leading-[18px] text-ink-400">{statusText(user)}</p>
          </div>
        </button>
        <button
          type="button"
          className={actionButton}
          title={`Message ${user.displayName}`}
          aria-label={`Message ${user.displayName}`}
          onClick={() => void startDm(user.id)}
        >
          <MessageSquare size={18} />
        </button>
        <button
          type="button"
          className={actionButton}
          title="Remove friend"
          aria-label={`Remove ${user.displayName} from friends`}
          onClick={() => {
            if (!window.confirm(`Remove ${user.displayName} from your friends?`)) return;
            void api
              .removeFriend(user.id)
              .then(() => refreshFriends())
              .catch((error: Error) => toast(error.message, 'error'));
          }}
        >
          <UserMinus size={18} />
        </button>
      </div>
    );
  }

  function section(label: string, list: User[]) {
    if (list.length === 0) return null;
    return (
      <section className="mb-6">
        <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
          {label} — {list.length}
        </h2>
        <div>{list.map(renderFriend)}</div>
      </section>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header className="flex h-12 shrink-0 items-center gap-3 bg-ink-800 px-3 shadow-[0_1px_0_rgba(0,0,0,0.2)] sm:gap-4 sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded p-1.5 text-ink-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="flex shrink-0 items-center gap-2 sm:border-r sm:border-ink-600 sm:pr-4">
          <Users size={20} className="hidden text-ink-400 sm:block" />
          <h1 className="text-[15px] font-semibold text-white">Friends</h1>
        </div>
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((entry) => (
            <button
              key={entry.key}
              type="button"
              onClick={() => setTab(entry.key)}
              className={`flex shrink-0 items-center gap-1.5 rounded-[4px] px-2 py-1 text-[14px] font-medium transition sm:text-[15px] ${
                tab === entry.key
                  ? 'bg-ink-700 text-white'
                  : 'text-ink-400 hover:bg-ink-750/60 hover:text-[#dbdee1]'
              }`}
            >
              {entry.label}
              {entry.badge ? (
                <span className="min-w-[16px] rounded-full bg-[#f23f43] px-1 text-center text-[11px] font-bold leading-4 text-white">
                  {entry.badge > 99 ? '99+' : entry.badge}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-5 sm:px-8">
        <div className="max-w-5xl">
          {tab === 'add' ? (
            <div className="max-w-2xl">
              <h2 className="text-[11px] font-bold uppercase tracking-[0.02em] text-[#b5bac1]">
                Add a friend
              </h2>
              <p className="mt-2 text-[15px] leading-6 text-[#b5bac1]">
                You can add friends with their Cove username. They will see the request in
                Pending and can accept it.
              </p>
              <form
                onSubmit={addFriend}
                className="mt-4 flex items-center gap-2 rounded-lg border border-ink-900 bg-ink-900 p-2 transition focus-within:ring-2 focus-within:ring-tide-400/60"
              >
                <input
                  aria-label="Username"
                  className="min-w-0 flex-1 bg-transparent px-2 text-[15px] text-[#dbdee1] outline-none placeholder:text-ink-500"
                  value={handle}
                  onChange={(event) => setHandle(event.target.value)}
                  placeholder="Enter a username"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={20}
                />
                <button
                  type="submit"
                  disabled={busy || !handle.trim()}
                  className="shrink-0 rounded-[3px] bg-tide-400 px-4 py-2 text-sm font-medium text-white transition hover:bg-tide-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy ? 'Sending…' : 'Send Friend Request'}
                </button>
              </form>
              <p className="mt-3 text-[13px] leading-5 text-ink-400">
                You need their exact username. @ is not needed.
              </p>
            </div>
          ) : null}

          {tab === 'pending' ? (
            <div className="space-y-8">
              <section>
                <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
                  Incoming — {friends?.incoming.length ?? 0}
                </h2>
                {(friends?.incoming ?? []).length === 0 ? (
                  <p className="py-3 text-[15px] text-ink-400">
                    There are no incoming friend requests.
                  </p>
                ) : (
                  (friends?.incoming ?? []).map(({ user }) => (
                    <div
                      key={user.id}
                      className="flex items-center gap-3 border-t border-[#3f4147] py-2.5 first:border-t-0"
                    >
                      <button
                        type="button"
                        onClick={() => openProfile(user)}
                        className="flex min-w-0 flex-1 items-center gap-3 rounded-[4px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                        aria-label={`Open ${user.displayName}'s profile`}
                      >
                        <Avatar
                          name={user.displayName}
                          color={user.avatarColor}
                          size={32}
                          status={statusOf(user)}
                          src={user.avatarUrl}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[15px] font-medium leading-5 text-white">
                            {user.displayName}
                          </p>
                          <p className="truncate text-[13px] leading-[18px] text-ink-400">
                            Incoming friend request
                          </p>
                        </div>
                      </button>
                      <button
                        type="button"
                        title="Accept"
                        aria-label={`Accept ${user.displayName}`}
                        onClick={() => void acceptFriendRequest(user)}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#248046] text-white transition hover:bg-[#1a6334]"
                      >
                        <Check size={18} />
                      </button>
                      <button
                        type="button"
                        title="Ignore"
                        aria-label={`Ignore ${user.displayName}`}
                        onClick={() =>
                          void api
                            .declineFriend(user.id)
                            .then(() => refreshFriends())
                            .catch((error: Error) => toast(error.message, 'error'))
                        }
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ink-750 text-[#b5bac1] transition hover:bg-[#da373c] hover:text-white"
                      >
                        <X size={18} />
                      </button>
                      <button
                        type="button"
                        title={`Block ${user.displayName}`}
                        aria-label={`Block ${user.displayName}`}
                        onClick={() => void blockPerson(user.id, user.displayName)}
                        className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ink-750 text-[#b5bac1] transition hover:bg-ink-650 hover:text-white sm:flex"
                      >
                        <Ban size={17} />
                      </button>
                    </div>
                  ))
                )}
              </section>

              <section>
                <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
                  Sent — {friends?.outgoing.length ?? 0}
                </h2>
                {(friends?.outgoing ?? []).length === 0 ? (
                  <p className="py-3 text-[15px] text-ink-400">There are no sent requests.</p>
                ) : (
                  (friends?.outgoing ?? []).map(({ user }) => (
                    <div
                      key={user.id}
                      className="flex items-center gap-3 border-t border-[#3f4147] py-2.5 first:border-t-0"
                    >
                      <button
                        type="button"
                        onClick={() => openProfile(user)}
                        className="flex min-w-0 flex-1 items-center gap-3 rounded-[4px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                        aria-label={`Open ${user.displayName}'s profile`}
                      >
                        <Avatar
                          name={user.displayName}
                          color={user.avatarColor}
                          size={32}
                          src={user.avatarUrl}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[15px] font-medium leading-5 text-white">
                            {user.displayName}
                          </p>
                          <p className="truncate text-[13px] leading-[18px] text-ink-400">
                            Outgoing friend request
                          </p>
                        </div>
                      </button>
                      <button
                        type="button"
                        title="Cancel request"
                        aria-label={`Cancel request to ${user.displayName}`}
                        onClick={() => void removeFriendLink(user)}
                        className={actionButton}
                      >
                        <X size={18} />
                      </button>
                    </div>
                  ))
                )}
              </section>
            </div>
          ) : null}

          {tab === 'all' || tab === 'online' ? (
            <>
              {tab === 'online' ? (
                online.length === 0 ? (
                  <div className="flex flex-col items-center gap-3 px-4 py-16 text-center">
                    <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[#41434a] text-ink-400">
                      <Users size={32} />
                    </div>
                    <p className="text-[20px] font-semibold text-white">No one is online right now.</p>
                    <p className="max-w-sm text-[15px] leading-6 text-ink-400">
                      When a friend comes online, you will see them here.
                    </p>
                  </div>
                ) : (
                  section('Online', online)
                )
              ) : all.length === 0 ? (
                <div className="flex flex-col items-center gap-3 px-4 py-16 text-center">
                  <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[#41434a] text-ink-400">
                    <UserPlus size={30} />
                  </div>
                  <p className="text-[20px] font-semibold text-white">Your friend list is empty.</p>
                  <p className="max-w-sm text-[15px] leading-6 text-ink-400">
                    Add friends with their username to start talking.
                  </p>
                </div>
              ) : (
                <>
                  {section('Online', online)}
                  {section('Offline', offline)}
                </>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
