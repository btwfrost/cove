import { api } from '../../lib/api';
import { leaveVoice } from '../../lib/socket';
import { dropLocalDms, setActiveDm, store, toast, upsertDmSummary } from '../../lib/store';
import type { DirectMessage, GuildMember, Message, User } from '../../lib/types';
import { markRecentDm } from '../../lib/dmList';

export const NO_MESSAGES: Message[] = [];
export const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];

/** Opens a conversation, adding it to the list when it is new to this tab. */
export async function startDm(userId: string) {
  try {
    const { dm } = await api.openDm(userId);
    markRecentDm(dm.id);
    store.set((state) => ({
      dms: state.dms.some((entry) => entry.dm.id === dm.id)
        ? state.dms
        : [{ dm, unread: 0 }, ...state.dms],
    }));
    setActiveDm(dm.id);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not open that conversation.', 'error');
  }
}

/** The name shown for a conversation: its own name, or the people in it. */
export function dmTitle(dm: DirectMessage, currentUserId?: string | null) {
  const custom = dm.name?.trim();
  if (custom) return custom;
  if (!dm.isGroup) return dm.peer?.displayName ?? 'Direct message';
  const members = dm.members ?? [];
  const others = members.filter((member) => member.id !== currentUserId);
  const list = others.length ? others : members;
  return list.length ? list.map((member) => member.displayName).join(', ') : 'Group';
}

/** Everyone in a conversation, including the viewer. */
export function dmMembersOf(dm: DirectMessage, me?: User | null): User[] {
  if (dm.members?.length) return dm.members;
  const list: User[] = [];
  if (me) list.push(me);
  if (dm.peer && dm.peer.id !== me?.id) list.push(dm.peer);
  return list;
}

/** The face or colour to show for a conversation row. */
export function dmAvatarMember(dm: DirectMessage, currentUserId?: string | null) {
  if (!dm.isGroup) return dm.peer;
  const members = dm.members ?? [];
  return members.find((member) => member.id !== currentUserId) ?? members[0] ?? dm.peer ?? null;
}

function dropLocalDm(dmId: string) {
  if (store.get().voice.channelId === `dm:${dmId}`) leaveVoice();
  dropLocalDms([dmId]);
}

/** Leaves a group or removes another member, with the local list kept in step. */
export async function removeGroupMember(dmId: string, person: User, meId?: string | null) {
  try {
    const result = await api.removeDmMember(dmId, person.id);
    if (person.id === meId) {
      const stillThere = store.get().dms.some((entry) => entry.dm.id === dmId);
      if (stillThere) {
        dropLocalDm(dmId);
        toast('You left the group.', 'info');
      }
    } else if (result.dm) {
      upsertDmSummary(result.dm, result.unread);
      toast(`${person.displayName} removed from the group.`, 'info');
    } else {
      if (store.get().dms.some((entry) => entry.dm.id === dmId)) dropLocalDm(dmId);
      toast(`${person.displayName} removed from the group.`, 'info');
    }
    return true;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not remove that person.', 'error');
    return false;
  }
}

/** The message row expects a guild member; a DM has no roles. */
export function asMember(user: User): GuildMember {
  return { ...user, role: 'member' };
}

/** mm:ss for a call timer. */
export function callTime(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
