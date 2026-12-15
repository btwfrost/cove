import { api } from '../../lib/api';
import { setActiveDm, store, toast } from '../../lib/store';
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

/** The message row expects a guild member; a DM has no roles. */
export function asMember(user: User): GuildMember {
  return { ...user, role: 'member' };
}

/** mm:ss for a call timer. */
export function callTime(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
