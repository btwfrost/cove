import type {
  DirectMessage,
  DmInvite,
  DmInviteLink,
  DmNotifyPref,
  DmSummary,
  Friends,
  Message,
  MissedCall,
  SearchUser,
  User,
} from '../types';
import { json, request } from './core';

export const socialApi = {
  friends: () => request<Friends>('/friends'),
  blocked: () => request<{ blocked: { user: User; at: number }[] }>('/blocks'),
  blockUser: (userId: string) =>
    request<{ ok: true }>(`/blocks/${userId}`, { method: 'POST' }),
  unblockUser: (userId: string) =>
    request<{ ok: true }>(`/blocks/${userId}`, { method: 'DELETE' }),
  requestFriend: (username: string) =>
    request<{ request: { user: User } }>('/friends/request', {
      method: 'POST',
      body: json({ username }),
    }),
  acceptFriend: (userId: string) =>
    request<{ ok: true }>('/friends/accept', { method: 'POST', body: json({ userId }) }),
  declineFriend: (userId: string) =>
    request<{ ok: true }>('/friends/decline', { method: 'POST', body: json({ userId }) }),
  removeFriend: (userId: string) =>
    request<{ ok: true }>(`/friends/${userId}`, { method: 'DELETE' }),
  searchUsers: (q: string) =>
    request<{ users: SearchUser[] }>(`/users/search?q=${encodeURIComponent(q)}`),

  openDm: (userId: string) =>
    request<{ dm: DirectMessage; unread?: number }>('/dms', {
      method: 'POST',
      body: json({ userId }),
    }),
  acceptDmRequest: (dmId: string) =>
    request<{ dm: DirectMessage; unread?: number }>(`/dms/${dmId}/accept`, { method: 'POST' }),
  declineDmRequest: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/decline`, { method: 'POST' }),
  createGroupDm: (userIds: string[], name?: string) =>
    request<{ dm: DirectMessage; unread?: number }>('/dms/group', {
      method: 'POST',
      body: json({ userIds, name }),
    }),
  renameDm: (dmId: string, name: string) =>
    request<{ dm: DirectMessage; unread?: number }>(`/dms/${dmId}`, {
      method: 'PATCH',
      body: json({ name }),
    }),
  addDmMembers: (dmId: string, userIds: string[]) =>
    request<{ dm: DirectMessage; unread?: number }>(`/dms/${dmId}/members`, {
      method: 'POST',
      body: json({ userIds }),
    }),
  removeDmMember: (dmId: string, userId: string) =>
    request<{ ok?: true; dm?: DirectMessage; unread?: number }>(
      `/dms/${dmId}/members/${userId}`,
      { method: 'DELETE' },
    ),
  dms: () => request<{ dms: DmSummary[] }>('/dms'),
  dmMessages: (dmId: string) =>
    request<{ messages: Message[] }>(`/dms/${dmId}/messages`),
  sendDm: (dmId: string, body: { content: string; id: string; mediaIds?: string[] }) =>
    request<{ message: Message }>(`/dms/${dmId}/messages`, { method: 'POST', body: json(body) }),
  editDm: (dmId: string, messageId: string, content: string) =>
    request<{ message: Message }>(`/dms/${dmId}/messages/${messageId}`, {
      method: 'PATCH',
      body: json({ content }),
    }),
  deleteDm: (dmId: string, messageId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/messages/${messageId}`, { method: 'DELETE' }),
  markDmRead: (dmId: string, at: number) =>
    request<{ ok: true }>(`/dms/${dmId}/read`, { method: 'POST', body: json({ at }) }),
  dmTyping: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/typing`, { method: 'POST' }),
  declineCall: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/decline-call`, { method: 'POST' }),

  dmNotify: (dmId: string) => request<DmNotifyPref>(`/dms/${dmId}/notify`),
  setDmNotify: (dmId: string, pref: DmNotifyPref) =>
    request<{ ok: true; level: string; sound: boolean }>(`/dms/${dmId}/notify`, {
      method: 'PUT',
      body: json(pref),
    }),
  dmInvites: () => request<{ invites: DmInvite[] }>('/dm-invites'),
  sendDmInvite: (dmId: string, userId: string) =>
    request<{ ok: true; inviteId: string }>(`/dms/${dmId}/invites`, {
      method: 'POST',
      body: json({ userId }),
    }),
  acceptDmInvite: (id: string) =>
    request<DmSummary>(`/dm-invites/${id}/accept`, { method: 'POST' }),
  declineDmInvite: (id: string) =>
    request<{ ok: true }>(`/dm-invites/${id}/decline`, { method: 'POST' }),
  dmInviteLink: (dmId: string) => request<{ link: DmInviteLink | null }>(`/dms/${dmId}/invite-link`),
  createDmInviteLink: (dmId: string) =>
    request<{ link: DmInviteLink }>(`/dms/${dmId}/invite-link`, { method: 'POST' }),
  revokeDmInviteLink: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/invite-link`, { method: 'DELETE' }),
  joinDmInviteLink: (code: string) =>
    request<DmSummary>(`/dm-invite-links/${encodeURIComponent(code)}/join`, { method: 'POST' }),
  missedCalls: (dmId: string) => request<{ missed: MissedCall[] }>(`/dms/${dmId}/missed`),
  reportMissedCall: (dmId: string, callerId: string) =>
    request<{ missed: MissedCall }>(`/dms/${dmId}/missed`, {
      method: 'POST',
      body: json({ callerId }),
    }),
  dismissMissedCall: (dmId: string, missedId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/missed/${missedId}`, { method: 'DELETE' }),
};
