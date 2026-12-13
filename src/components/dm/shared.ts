import { api } from '../../lib/api';
import { setActiveDm, store, toast } from '../../lib/store';
import type { GuildMember, Message, User } from '../../lib/types';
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

/** The message row expects a guild member; a DM has no roles. */
export function asMember(user: User): GuildMember {
  return { ...user, role: 'member' };
}

/** mm:ss for a call timer. */
export function callTime(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
