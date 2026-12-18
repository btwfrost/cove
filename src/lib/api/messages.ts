import type {
  BotCommand,
  ChannelAccess,
  ForumPost,
  ForumSort,
  LinkPreview,
  Message,
  PinnedMessage,
  ReactionRole,
  SavedMessage,
} from '../types';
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
  channelCommands: (channelId: string) =>
    request<{ commands: BotCommand[] }>(`/channels/${channelId}/commands`),
  commandAutocomplete: (channelId: string, name: string, option: string, query: string) =>
    request<{ choices: { name: string; value: string | number }[] }>(
      `/channels/${channelId}/commands/${encodeURIComponent(name)}/autocomplete`,
      { method: 'POST', body: json({ option, query }) },
    ),
  messageComponent: (messageId: string, customId: string, values: string[] = []) =>
    request<{ pending: true; interaction: { id: string } }>(`/messages/${messageId}/interactions`, {
      method: 'POST',
      body: json({ customId, values }),
    }),
  submitBotModal: (interactionId: string, values: Record<string, string>) =>
    request<{ pending: true; interaction: { id: string; customId: string } }>(
      `/interactions/${encodeURIComponent(interactionId)}/modal`,
      { method: 'POST', body: json({ values }) },
    ),
  sendMessage: (channelId: string, body: { content: string; id: string; mediaIds?: string[] }) =>
    request<{ message?: Message; pending?: boolean; interaction?: { id: string } }>(
      `/channels/${channelId}/messages`,
      {
        method: 'POST',
        body: json(body),
      },
    ),
  sendSticker: (channelId: string, stickerId: string) =>
    request<{ message: Message }>(`/channels/${channelId}/messages`, {
      method: 'POST',
      body: json({ stickerId }),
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
  forwardMessage: (id: string, channelId: string) =>
    request<{ message: Message }>(`/messages/${id}/forward`, {
      method: 'POST',
      body: json({ channelId }),
    }),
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

  forumPosts: (channelId: string, options?: { sort?: ForumSort; tag?: string | null }) => {
    const params = new URLSearchParams();
    if (options?.sort) params.set('sort', options.sort);
    if (options?.tag) params.set('tag', options.tag);
    const query = params.toString();
    return request<{
      posts: ForumPost[];
      tags: string[];
      sort: ForumSort;
      tag: string | null;
    }>(`/channels/${channelId}/forum-posts${query ? `?${query}` : ''}`);
  },
  createForumPost: (
    channelId: string,
    body: { title: string; content: string; tags: string[]; id?: string },
  ) =>
    request<{ post: ForumPost; message: ForumPost }>(`/channels/${channelId}/forum-posts`, {
      method: 'POST',
      body: json(body),
    }),
  updateForumMeta: (
    messageId: string,
    body: { title?: string; tags?: string[]; locked?: boolean; pinned?: boolean },
  ) =>
    request<{ post: ForumPost }>(`/messages/${messageId}/forum-meta`, {
      method: 'PATCH',
      body: json(body),
    }),
  linkPreview: (url: string) =>
    request<{ preview: LinkPreview | null }>(`/link-preview?url=${encodeURIComponent(url)}`),

  markRead: (channelId: string, at: number) =>
    request<{ ok: true }>(`/channels/${channelId}/read`, { method: 'POST', body: json({ at }) }),
  typing: (channelId: string) =>
    request<{ ok: true }>(`/channels/${channelId}/typing`, { method: 'POST' }),
};
