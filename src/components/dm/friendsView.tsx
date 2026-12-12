import { useEffect, useState } from 'react';
import { ArrowLeft, Ban, Check, MessageSquarePlus, UserMinus, Users, X } from 'lucide-react';
import { api } from '../../lib/api';
import { refreshFriends, store, toast, useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { Avatar, Button, Field, inputClass } from '../ui';
import { blockPerson } from '../layout/actions';
import { openProfile } from '../userActions';
import { startDm } from './shared';

type Tab = 'all' | 'online' | 'pending' | 'add';

/** Friends: everyone, who is online, requests and the add form. */
export function FriendsView() {
  const friends = useApp((state) => state.friends);
  const presence = useApp((state) => state.presence);
  const [tab, setTab] = useState<Tab>('all');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const incoming = friends?.incoming.length ?? 0;

  useEffect(() => {
    void refreshFriends();
  }, []);

  const statusOf = (user: User) => presence[user.id] ?? user.status;
  const all = friends?.friends ?? [];
  const online = all.filter((user) => statusOf(user) !== 'offline' && statusOf(user) !== 'invisible');
  const pending = (friends?.incoming ?? []).length + (friends?.outgoing ?? []).length;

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

  const tabs: { key: Tab; label: string }[] = [
    { key: 'all', label: `All ${all.length}` },
    { key: 'online', label: `Online ${online.length}` },
    { key: 'pending', label: `Pending ${pending}` },
    { key: 'add', label: 'Add friend' },
  ];

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink-700/80 px-3 sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <Users size={17} className="text-slate-400" />
        <h1 className="text-[0.95rem] font-semibold text-white">Friends</h1>
        {incoming > 0 ? (
          <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
            {incoming} new
          </span>
        ) : null}
      </header>

      <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-ink-700/80 px-3 py-2">
        {tabs.map((entry) => (
          <button
            key={entry.key}
            type="button"
            onClick={() => setTab(entry.key)}
            className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
              tab === entry.key
                ? 'bg-ink-700 text-white'
                : 'text-slate-400 hover:bg-ink-750 hover:text-slate-200'
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {tab === 'add' ? (
          <form onSubmit={addFriend} className="max-w-md space-y-3">
            <Field label="Add a friend" hint="username">
              <div className="flex gap-2">
                <input
                  className={inputClass}
                  value={handle}
                  onChange={(event) => setHandle(event.target.value)}
                  placeholder="tidewalker"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={20}
                />
                <Button type="submit" disabled={busy || !handle.trim()} className="shrink-0">
                  {busy ? 'Sending…' : 'Send'}
                </Button>
              </div>
            </Field>
            <p className="text-xs leading-relaxed text-slate-500">
              They see the request in the Pending tab and can accept it. You need their exact
              username, without the @.
            </p>
          </form>
        ) : null}

        {tab === 'pending' ? (
          <div className="space-y-6">
            <section>
              <h2 className="mb-2 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
                Incoming — {friends?.incoming.length ?? 0}
              </h2>
              {(friends?.incoming ?? []).length === 0 ? (
                <p className="text-sm text-slate-500">No requests waiting.</p>
              ) : (
                (friends?.incoming ?? []).map(({ user }) => (
                  <div
                    key={user.id}
                    className="flex items-center gap-3 border-t border-ink-700/60 py-2.5"
                  >
                    <button
                      type="button"
                      onClick={() => openProfile(user)}
                      className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                      aria-label={`Open ${user.displayName}'s profile`}
                    >
                      <Avatar
                        name={user.displayName}
                        color={user.avatarColor}
                        size={34}
                        status={statusOf(user)}
                        src={user.avatarUrl}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold text-slate-100">
                          {user.displayName}
                        </p>
                        <p className="truncate text-xs text-slate-500">@{user.username}</p>
                      </div>
                    </button>
                    <Button
                      variant="primary"
                      className="px-3 py-1.5 text-xs"
                      onClick={() =>
                        void api
                          .acceptFriend(user.id)
                          .then(() => refreshFriends())
                          .then(() => toast(`You and ${user.displayName} are friends.`, 'success'))
                          .catch((error: Error) => toast(error.message, 'error'))
                      }
                    >
                      <Check size={14} /> Accept
                    </Button>
                    <Button
                      variant="subtle"
                      className="px-3 py-1.5 text-xs"
                      onClick={() =>
                        void api
                          .declineFriend(user.id)
                          .then(() => refreshFriends())
                          .catch((error: Error) => toast(error.message, 'error'))
                      }
                    >
                      <X size={14} />
                    </Button>
                    <Button
                      variant="ghost"
                      className="px-2 py-1.5 text-xs text-slate-500 hover:text-rose-300"
                      title={`Block ${user.displayName}`}
                      aria-label={`Block ${user.displayName}`}
                      onClick={() => void blockPerson(user.id, user.displayName)}
                    >
                      <Ban size={14} />
                    </Button>
                  </div>
                ))
              )}
            </section>

            <section>
              <h2 className="mb-2 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
                Sent — {friends?.outgoing.length ?? 0}
              </h2>
              {(friends?.outgoing ?? []).length === 0 ? (
                <p className="text-sm text-slate-500">Nothing sent yet.</p>
              ) : (
                (friends?.outgoing ?? []).map(({ user }) => (
                  <div
                    key={user.id}
                    className="flex items-center gap-3 border-t border-ink-700/60 py-2.5"
                  >
                    <button
                      type="button"
                      onClick={() => openProfile(user)}
                      className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                      aria-label={`Open ${user.displayName}'s profile`}
                    >
                      <Avatar
                        name={user.displayName}
                        color={user.avatarColor}
                        size={34}
                        src={user.avatarUrl}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold text-slate-100">
                          {user.displayName}
                        </p>
                        <p className="truncate text-xs text-slate-500">Waiting for them</p>
                      </div>
                    </button>
                    <Button
                      variant="ghost"
                      className="px-3 py-1.5 text-xs"
                      onClick={() =>
                        void api
                          .removeFriend(user.id)
                          .then(() => refreshFriends())
                          .catch((error: Error) => toast(error.message, 'error'))
                      }
                    >
                      Cancel
                    </Button>
                  </div>
                ))
              )}
            </section>
          </div>
        ) : null}

        {tab === 'all' || tab === 'online' ? (
          <div>
            {(tab === 'all' ? all : online).length === 0 ? (
              <p className="text-sm text-slate-500">
                {tab === 'online' ? 'Nobody is online right now.' : 'Your list is empty.'}
              </p>
            ) : (
              (tab === 'all' ? all : online).map((user) => (
                <div
                  key={user.id}
                  className="flex items-center gap-3 border-t border-ink-700/60 py-2.5 first:border-t-0"
                >
                  <button
                    type="button"
                    onClick={() => openProfile(user)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                    aria-label={`Open ${user.displayName}'s profile`}
                  >
                    <Avatar
                      name={user.displayName}
                      color={user.avatarColor}
                      size={34}
                      status={statusOf(user)}
                      src={user.avatarUrl}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-slate-100">
                        {user.displayName}
                      </p>
                      <p className="truncate text-xs text-slate-500">@{user.username}</p>
                    </div>
                  </button>
                  <Button
                    variant="subtle"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void startDm(user.id)}
                  >
                    <MessageSquarePlus size={14} /> Message
                  </Button>
                  <Button
                    variant="ghost"
                    className="px-2 py-1.5 text-xs"
                    title="Remove friend"
                    onClick={() => {
                      if (!window.confirm(`Remove ${user.displayName} from your friends?`)) return;
                      void api
                        .removeFriend(user.id)
                        .then(() => refreshFriends())
                        .catch((error: Error) => toast(error.message, 'error'));
                    }}
                  >
                    <UserMinus size={14} />
                  </Button>
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
