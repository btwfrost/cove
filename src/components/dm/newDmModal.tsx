import { useEffect, useState } from 'react';
import { Search, UserPlus, Users } from 'lucide-react';
import { api } from '../../lib/api';
import { refreshFriends, store, toast } from '../../lib/store';
import type { SearchUser } from '../../lib/types';
import { Avatar, Modal, inputClass } from '../ui';
import { startDm } from './shared';

/** Search a username: friends open a chat, anyone else gets a request. */
export function NewDmModal() {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchUser[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const term = query.trim().replace(/^@/, '');
    if (term.length < 1) {
      setResults(null);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void api
        .searchUsers(term)
        .then((data) => {
          if (alive) setResults(data.users);
        })
        .catch(() => undefined);
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  async function pick(user: SearchUser) {
    if (busyId) return;
    setBusyId(user.id);
    if (user.relation === 'none') {
      try {
        await api.requestFriend(user.username);
        toast(`Friend request sent to ${user.displayName}.`, 'success');
        await refreshFriends();
      } catch (error) {
        toast(error instanceof Error ? error.message : 'Could not send the request.', 'error');
      }
      setBusyId(null);
      return;
    }
    store.set({ modal: { kind: 'none' } });
    await startDm(user.id);
  }

  return (
    <Modal
      title="New message"
      subtitle="Search by username. Friends open a chat; anyone else gets a friend request."
      onClose={() => store.set({ modal: { kind: 'none' } })}
    >
      <div className="space-y-3">
        <div className="relative">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
          <input
            className={`${inputClass} pl-9`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search a username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            maxLength={20}
          />
        </div>

        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'group-dm' } })}
          className="flex w-full items-center justify-center gap-2 rounded-[4px] border border-ink-600 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-tide-500/50 hover:text-white"
        >
          <Users size={14} /> New group message
        </button>

        <div className="max-h-72 space-y-1 overflow-y-auto">
          {results === null ? (
            <p className="px-1 py-2 text-xs text-slate-500">
              Type at least one letter. Results show whether you are already friends.
            </p>
          ) : results.length === 0 ? (
            <p className="px-1 py-2 text-xs text-slate-500">Nobody matches that username.</p>
          ) : (
            results.map((user) => (
              <button
                key={user.id}
                type="button"
                onClick={() => void pick(user)}
                disabled={Boolean(busyId) || user.relation === 'self'}
                className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition hover:bg-ink-750 disabled:opacity-50"
              >
                <Avatar
                  name={user.displayName}
                  color={user.avatarColor}
                  size={32}
                  status={user.status}
                  src={user.avatarUrl}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-100">
                    {user.displayName}
                  </span>
                  <span className="block truncate text-xs text-slate-500">@{user.username}</span>
                </span>
                <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  {user.relation === 'friend'
                    ? 'Message'
                    : user.relation === 'incoming'
                      ? 'Accept in Friends'
                      : user.relation === 'outgoing'
                        ? 'Request sent'
                        : user.relation === 'self'
                          ? 'You'
                          : 'Add'}
                </span>
                <UserPlus size={14} className="shrink-0 text-slate-600" />
              </button>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}
