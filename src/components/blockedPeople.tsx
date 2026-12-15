import { useEffect, useState } from 'react';
import { Ban, UserX } from 'lucide-react';
import { api } from '../lib/api';
import { refreshDms, refreshFriends, toast } from '../lib/store';
import type { BlockedPerson } from '../lib/types';
import { Avatar, Button } from './ui';

/** The people this account has blocked, with an unblock button for each. */
export function BlockedPeople() {
  const [people, setPeople] = useState<BlockedPerson[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void api
      .blocked()
      .then(({ blocked }) => {
        if (alive) setPeople(blocked);
      })
      .catch(() => {
        if (alive) toast('Could not load the blocked list.', 'error');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function unblock(person: BlockedPerson) {
    if (busy) return;
    setBusy(person.user.id);
    try {
      await api.unblockUser(person.user.id);
      setPeople((list) => list.filter((entry) => entry.user.id !== person.user.id));
      toast(`${person.user.displayName} is unblocked.`, 'success');
      void refreshFriends();
      void refreshDms();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not unblock that person.', 'error');
    }
    setBusy(null);
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
        <Ban size={15} className="text-rose-300" /> Blocked people
      </p>
      <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
        A blocked person cannot message you, call you, or send a friend request. They are also
        removed from groups you share. They are not told who blocked them.
      </p>

      {loading ? (
        <p className="mt-2 text-xs text-slate-500">Loading…</p>
      ) : people.length === 0 ? (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-slate-500">
          <UserX size={13} /> Nobody is blocked.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-ink-800">
          {people.map((person) => (
            <li key={person.user.id} className="flex items-center gap-2 py-2">
              <Avatar
                name={person.user.displayName}
                color={person.user.avatarColor}
                size={28}
                src={person.user.avatarUrl}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-slate-200">
                  {person.user.displayName}
                </span>
                <span className="block truncate text-[10px] text-slate-500">
                  @{person.user.username}
                </span>
              </span>
              <Button
                type="button"
                variant="ghost"
                className="shrink-0 px-2 py-1 text-[11px]"
                disabled={busy === person.user.id}
                onClick={() => void unblock(person)}
              >
                {busy === person.user.id ? '…' : 'Unblock'}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
