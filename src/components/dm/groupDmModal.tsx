import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Link2, LogOut, Shield, Trash2, UserPlus, Users } from 'lucide-react';
import { api } from '../../lib/api';
import { shownPresence } from '../../lib/presence';
import {
  closeModal,
  openModal,
  refreshFriends,
  setActiveDm,
  store,
  toast,
  upsertDmSummary,
  useApp,
} from '../../lib/store';
import { markRecentDm } from '../../lib/dmList';
import type { DmInviteLink, DmNotifyPref, User } from '../../lib/types';
import { Avatar, Modal, inputClass } from '../ui';
import { openProfile } from '../userActions';
import { dmMembersOf, removeGroupMember } from './shared';

/**
 * Creates a group message, or edits one: name, friends to add, people to
 * remove. Opening it on a one to one thread lets that thread grow into a group.
 */
export function GroupDmModal({ dmId }: { dmId?: string }) {
  const me = useApp((state) => state.user);
  const dm = useApp((state) =>
    dmId ? (state.dms.find((entry) => entry.dm.id === dmId)?.dm ?? null) : null,
  );
  const friends = useApp((state) => state.friends?.friends ?? []);
  const presence = useApp((state) => state.presence);
  const isGroup = Boolean(dm?.isGroup);
  const [name, setName] = useState(dmId ? (dm?.name ?? '') : '');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [notify, setNotify] = useState<DmNotifyPref>({ level: 'all', sound: true });
  const [link, setLink] = useState<DmInviteLink | null>(null);

  useEffect(() => {
    if (!store.get().friends) void refreshFriends();
  }, []);

  useEffect(() => {
    if (!dmId || !isGroup) return;
    let alive = true;
    api
      .dmNotify(dmId)
      .then((pref) => {
        if (alive) setNotify(pref);
      })
      .catch(() => undefined);
    api
      .dmInviteLink(dmId)
      .then((result) => {
        if (alive) setLink(result.link);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [dmId, isGroup]);

  useEffect(() => {
    if (dmId && !dm) closeModal();
  }, [dmId, dm]);

  const GROUP_MAX = 10;
  const members = useMemo(() => dmMembersOf(dm ?? { id: '', peer: null }, me), [dm, me]);
  const full = members.length >= GROUP_MAX;
  const memberIds = useMemo(() => new Set(members.map((member) => member.id)), [members]);
  const addable = useMemo(
    () => friends.filter((friend) => friend.id !== me?.id && !memberIds.has(friend.id)),
    [friends, memberIds, me?.id],
  );

  function toggle(userId: string) {
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  }

  async function create() {
    if (busy || picked.size < 2) return;
    setBusy('create');
    try {
      const result = await api.createGroupDm([...picked], name.trim());
      markRecentDm(result.dm.id);
      upsertDmSummary(result.dm, result.unread ?? 0);
      closeModal();
      setActiveDm(result.dm.id);
      toast('Group message created.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create the group.', 'error');
    }
    setBusy(null);
  }

  async function rename() {
    if (!dmId || !dm || !isGroup || busy) return;
    setBusy('rename');
    try {
      const result = await api.renameDm(dmId, name.trim());
      upsertDmSummary(result.dm, result.unread);
      toast('Group name saved.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not rename the group.', 'error');
    }
    setBusy(null);
  }

  async function addPerson(person: User) {
    if (!dmId || busy) return;
    setBusy(`add:${person.id}`);
    try {
      if (isGroup) {
        await api.sendDmInvite(dmId, person.id);
        toast(`Invitation sent to ${person.displayName}.`, 'success');
      } else {
        const result = await api.addDmMembers(dmId, [person.id]);
        upsertDmSummary(result.dm, result.unread);
        toast(`${person.displayName} added to the group.`, 'success');
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not add that person.', 'error');
    }
    setBusy(null);
  }

  async function updateNotify(next: DmNotifyPref) {
    if (!dmId || !isGroup) return;
    const before = notify;
    setNotify(next);
    try {
      await api.setDmNotify(dmId, next);
    } catch (error) {
      setNotify(before);
      toast(error instanceof Error ? error.message : 'Could not save that choice.', 'error');
    }
  }

  async function makeLink() {
    if (!dmId || busy) return;
    setBusy('link');
    try {
      const result = await api.createDmInviteLink(dmId);
      setLink(result.link);
      toast('Invite link ready.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create an invite link.', 'error');
    }
    setBusy(null);
  }

  async function revokeLink() {
    if (!dmId || busy) return;
    setBusy('link');
    try {
      await api.revokeDmInviteLink(dmId);
      setLink(null);
      toast('Invite link revoked.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not revoke the link.', 'error');
    }
    setBusy(null);
  }

  async function copyLink() {
    if (!link) return;
    const url = `${window.location.origin}${link.path}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied.', 'success');
    } catch {
      window.prompt('Copy this invite link:', url);
    }
  }

  async function removePerson(person: User) {
    if (!dmId || busy) return;
    if (!window.confirm(`Remove ${person.displayName} from the group?`)) return;
    setBusy(`remove:${person.id}`);
    const ok = await removeGroupMember(dmId, person, me?.id);
    if (ok && !store.get().dms.some((entry) => entry.dm.id === dmId)) closeModal();
    setBusy(null);
  }

  if (dmId && !dm) return null;

  if (!dmId) {
    return (
      <Modal
        title="New group message"
        subtitle="Pick at least two friends and give the group a name. Only friends can join."
        onClose={closeModal}
      >
        <div className="space-y-3">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Group name (optional)"
            aria-label="Group name"
            maxLength={100}
          />
          <div className="max-h-64 space-y-1 overflow-y-auto rounded-lg border border-ink-700 bg-ink-850 p-1">
            {friends.length === 0 ? (
              <p className="px-2 py-3 text-xs text-slate-500">
                Add some friends first, then come back to make a group.
              </p>
            ) : (
              friends
                .filter((friend) => friend.id !== me?.id)
                .map((friend) => {
                  const on = picked.has(friend.id);
                  const atLimit = picked.size >= GROUP_MAX - 1;
                  return (
                    <button
                      key={friend.id}
                      type="button"
                      aria-pressed={on}
                      disabled={!on && atLimit}
                      onClick={() => toggle(friend.id)}
                      className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-40 ${
                        on ? 'bg-tide-500/15' : 'hover:bg-ink-750'
                      }`}
                    >
                      <Avatar
                        name={friend.displayName}
                        color={friend.avatarColor}
                        size={28}
                        src={friend.avatarUrl}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-slate-100">
                          {friend.displayName}
                        </span>
                        <span className="block truncate text-[11px] text-slate-500">
                          @{friend.username}
                        </span>
                      </span>
                      <span
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${
                          on
                            ? 'border-tide-400 bg-tide-400 text-white'
                            : 'border-ink-500 text-transparent'
                        }`}
                      >
                        <Check size={13} />
                      </span>
                    </button>
                  );
                })
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">
              {picked.size} selected · up to {GROUP_MAX} people
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={closeModal}
                className="rounded-[4px] border border-ink-600 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={Boolean(busy) || picked.size < 2}
                onClick={() => void create()}
                className="flex items-center gap-1.5 rounded-[4px] bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Users size={14} /> Create group
              </button>
            </div>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={isGroup ? 'Group settings' : 'Add people'}
      subtitle={
        isGroup
          ? 'Change the name, invite friends, set notices, or remove people from this group.'
          : 'Add a friend to turn this conversation into a group.'
      }
      onClose={closeModal}
    >
      <div className="space-y-4">
        {isGroup ? (
          <div>
            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Group name
            </label>
            <div className="flex gap-2">
              <input
                className={inputClass}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Use the member names"
                aria-label="Group name"
                maxLength={100}
              />
              <button
                type="button"
                disabled={Boolean(busy) || (dm?.name ?? '') === name.trim()}
                onClick={() => void rename()}
                className="shrink-0 rounded-[4px] bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Save name
              </button>
            </div>
          </div>
        ) : null}

        {isGroup ? (
          <div className="space-y-2 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Notifications
            </p>
            <div className="flex flex-wrap gap-1.5">
              {([
                ['all', 'All messages'],
                ['mentions', 'Mentions only'],
                ['none', 'Muted'],
              ] as const).map(([level, label]) => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={notify.level === level}
                  onClick={() => void updateNotify({ ...notify, level })}
                  className={`rounded-[4px] border px-2.5 py-1 text-[11px] font-medium transition ${
                    notify.level === level
                      ? 'border-tide-400/70 bg-tide-500/20 text-white'
                      : 'border-ink-600 text-slate-300 hover:border-tide-500/50 hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={notify.sound}
                disabled={notify.level === 'none'}
                onChange={(event) => void updateNotify({ ...notify, sound: event.target.checked })}
              />
              Play a sound and send phone notices
            </label>
            <p className="text-[11px] text-slate-500">
              Turning this off keeps the group quiet on this account. Mentions only still alerts you
              when someone writes @yourname.
            </p>
          </div>
        ) : null}

        {isGroup ? (
          <div className="space-y-2 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <Link2 size={12} /> Invite link
            </p>
            {link ? (
              <>
                <div className="flex gap-2">
                  <input
                    readOnly
                    aria-label="Group invite link"
                    value={`${window.location.origin}${link.path}`}
                    className={`${inputClass} text-[11px]`}
                    onFocus={(event) => event.target.select()}
                  />
                  <button
                    type="button"
                    onClick={() => void copyLink()}
                    aria-label="Copy invite link"
                    className="flex shrink-0 items-center gap-1 rounded-[4px] bg-tide-400 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-tide-500"
                  >
                    <Copy size={12} /> Copy
                  </button>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void revokeLink()}
                  className="flex items-center gap-1 rounded-[4px] border border-ink-600 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                >
                  <Trash2 size={12} /> Revoke link
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void makeLink()}
                className="flex items-center gap-1.5 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-tide-500/60 hover:text-white disabled:opacity-50"
              >
                <Link2 size={12} /> Create invite link
              </button>
            )}
            <p className="text-[11px] text-slate-500">
              Anyone signed in with this link can join the group until you revoke it.
            </p>
          </div>
        ) : null}

        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            People in this conversation
          </p>
          <div className="space-y-1">
            {members.map((member) => {
              const self = member.id === me?.id;
              return (
                <div
                  key={member.id}
                  className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-ink-750/60"
                >
                  <button
                    type="button"
                    onClick={() => openProfile(member)}
                    aria-label={`Open ${member.displayName}'s profile`}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
                  >
                    <Avatar
                      name={member.displayName}
                      color={member.avatarColor}
                      size={28}
                      src={member.avatarUrl}
                      status={shownPresence(presence, member, me?.id)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-slate-100">
                        {member.displayName}
                        {self ? ' (you)' : ''}
                      </span>
                      <span className="block truncate text-[11px] text-slate-500">
                        @{member.username}
                      </span>
                    </span>
                  </button>
                  {isGroup ? (
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => void removePerson(member)}
                      aria-label={self ? 'Leave group' : `Remove ${member.displayName}`}
                      title={self ? 'Leave group' : `Remove ${member.displayName}`}
                      className="flex items-center gap-1 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-400 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                    >
                      {self ? <LogOut size={12} /> : null}
                      {self ? 'Leave' : 'Remove'}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>

        {isGroup ? (
          <button
            type="button"
            onClick={() => openModal({ kind: 'group-safety', dmId })}
            className="flex w-full items-start gap-2.5 rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2 text-left transition hover:border-rose-500/40 hover:bg-ink-900/70"
          >
            <Shield size={15} className="mt-0.5 shrink-0 text-rose-300" />
            <span className="min-w-0">
              <span className="block text-xs font-medium text-slate-200">Group safety</span>
              <span className="block text-[11px] text-slate-500">
                Report the group, report or block a member, or leave.
              </span>
            </span>
          </button>
        ) : null}

        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            {isGroup ? 'Invite friends' : 'Add friends'}
          </p>
          <div className="max-h-48 space-y-1 overflow-y-auto">
            {full ? (
              <p className="px-2 py-2 text-xs text-slate-500">
                This group is full. A group holds up to {GROUP_MAX} people.
              </p>
            ) : addable.length === 0 ? (
              <p className="px-2 py-2 text-xs text-slate-500">
                {isGroup
                  ? 'No friends are left to invite.'
                  : 'No friends are left to add.'}
              </p>
            ) : (
              addable.map((friend) => (
                <div
                  key={friend.id}
                  className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-ink-750/60"
                >
                  <Avatar
                    name={friend.displayName}
                    color={friend.avatarColor}
                    size={28}
                    src={friend.avatarUrl}
                    status={shownPresence(presence, friend, me?.id)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-slate-100">
                      {friend.displayName}
                    </span>
                    <span className="block truncate text-[11px] text-slate-500">
                      @{friend.username}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={Boolean(busy) || full}
                    onClick={() => void addPerson(friend)}
                    aria-label={`${isGroup ? 'Invite' : 'Add'} ${friend.displayName}`}
                    className="flex items-center gap-1 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:border-tide-500/60 hover:text-white disabled:opacity-50"
                  >
                    <UserPlus size={12} /> {isGroup ? 'Invite' : 'Add'}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
