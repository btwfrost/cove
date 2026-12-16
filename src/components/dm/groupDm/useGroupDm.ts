import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../lib/api';
import { markRecentDm } from '../../../lib/dmList';
import {
  closeModal,
  refreshFriends,
  setActiveDm,
  store,
  toast,
  upsertDmSummary,
  useApp,
} from '../../../lib/store';
import type { DmInviteLink, DmNotifyPref, User } from '../../../lib/types';
import { dmMembersOf, removeGroupMember } from '../shared';

export const GROUP_MAX = 10;

export function useGroupDm(dmId?: string) {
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

  return {
    me,
    dm,
    friends,
    presence,
    isGroup,
    name,
    setName,
    picked,
    busy,
    notify,
    link,
    members,
    full,
    addable,
    toggle,
    create,
    rename,
    addPerson,
    updateNotify,
    makeLink,
    revokeLink,
    copyLink,
    removePerson,
  };
}
