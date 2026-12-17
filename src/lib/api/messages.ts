import type { ChannelAccess, Message, PinnedMessage, ReactionRole, SavedMessage } from '../types';
import { json, request } from './core';

export const messagesApi = {
  messages: (channelId: string, before?: number, cancel?: AbortSignal) =>
    request<{ messages: Message[]; hasMore: boolean } & ChannelAccess>(
      `/channels/${channelId}/messages${before ? `?before=${before}` : ''}`,
      {
        // A hung request must end in an error and a retry, not a spinner for ever.
        // A newer open click can also cancel an older one at once.
        signal: cancel
          ? AbortSignal.any([cancel, AbortSignal.timeout(12_000)])
          : AbortSignal.timeout(12_000),
      },
    ),
  channelAccess: (channelId: string) =>
    request<ChannelAccess>(`/channels/${channelId}/access`),
  sendMessage: (channelId: string, body: { content: string; id: string; mediaIds?: string[] }) =>
    request<{ message: Message }>(`/channels/${channelId}/messages`, {
      method: 'POST',
      body: json(body),
    }),
  createPoll: (
    channelId: string,
    body: { question: string; options: string[]; durationHours: number },
  ) =>
    request<{ message: Message }>(`/channels/${channelId}/polls`, {
      method: 'POST',
      body: json(body),
    }),
  votePoll: (messageId: string, body: { optionIndex: number; remove?: boolean }) =>
    request<{ message: Message }>(`/messages/${messageId}/poll/vote`, {
      method: 'POST',
      body: json(body),
    }),
  editMessage: (id: string, content: string) =>
    request<{ message: Message }>(`/messages/${id}`, { method: 'PATCH', body: json({ content }) }),
  deleteMessage: (id: string) => request<{ ok: true }>(`/messages/${id}`, { method: 'DELETE' }),
  react: (id: string, emoji: string) =>
    request<{ message: Message; role: { id: string; name: string } | null; granted: boolean }>(
      `/messages/${id}/reactions`,
      { method: 'POST', body: json({ emoji }) },
    ),
  channelReactionRoles: (channelId: string) =>
    request<{ roles: ReactionRole[] }>(`/channels/${channelId}/reaction-roles`),
  messageReactionRoles: (messageId: string) =>
    request<{ roles: ReactionRole[] }>(`/messages/${messageId}/reaction-roles`),
  setReactionRole: (messageId: string, body: { emoji: string; roleId: string }) =>
    request<{ ok: true }>(`/messages/${messageId}/reaction-roles`, {
      method: 'PUT',
      body: json(body),
    }),
  deleteReactionRole: (messageId: string, emoji: string) =>
    request<{ ok: true }>(`/messages/${messageId}/reaction-roles/${encodeURIComponent(emoji)}`, {
      method: 'DELETE',
    }),
  savedMessages: () => request<{ saved: SavedMessage[] }>('/saved'),
  saveMessage: (id: string) =>
    request<{ ok: true; savedAt: number; alreadySaved: boolean }>(`/messages/${id}/save`, {
      method: 'PUT',
      body: json({}),
    }),
  unsaveMessage: (id: string) =>
    request<{ ok: true }>(`/messages/${id}/save`, { method: 'DELETE' }),
  saveDmMessage: (id: string) =>
    request<{ ok: true; savedAt: number; alreadySaved: boolean }>(`/dm-messages/${id}/save`, {
      method: 'PUT',
      body: json({}),
    }),
  unsaveDmMessage: (id: string) =>
    request<{ ok: true }>(`/dm-messages/${id}/save`, { method: 'DELETE' }),
  pins: (channelId: string) =>
    request<{ pins: PinnedMessage[] }>(`/channels/${channelId}/pins`),
  pinMessage: (id: string) =>
    request<{ message: Message }>(`/messages/${id}/pin`, { method: 'PUT' }),
  unpinMessage: (id: string) =>
    request<{ ok: true }>(`/messages/${id}/pin`, { method: 'DELETE' }),

  markRead: (channelId: string, at: number) =>
    request<{ ok: true }>(`/channels/${channelId}/read`, { method: 'POST', body: json({ at }) }),
  typing: (channelId: string) =>
    request<{ ok: true }>(`/channels/${channelId}/typing`, { method: 'POST' }),
};
