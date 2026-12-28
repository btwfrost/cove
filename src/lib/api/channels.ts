import type { Channel, ChannelCategory, ChannelOverride } from '../types';
import { json, request } from './core';

export const channelsApi = {
  createChannel: (
    guildId: string,
    body: { name: string; type: 'text' | 'voice' | 'stage' | 'forum'; forumTags?: string[] },
  ) =>
    request<{ channel: Channel }>(`/guilds/${guildId}/channels`, {
      method: 'POST',
      body: json(body),
    }),
  updateChannel: (
    id: string,
    body: {
      name?: string;
      topic?: string;
      position?: number;
      categoryId?: string | null;
      forumTags?: string[];
    },
  ) =>
    request<{ channel: Channel }>(`/channels/${id}`, { method: 'PATCH', body: json(body) }),
  deleteChannel: (id: string) => request<{ ok: true }>(`/channels/${id}`, { method: 'DELETE' }),

  createCategory: (guildId: string, body: { name: string }) =>
    request<{ category: ChannelCategory }>(`/guilds/${guildId}/categories`, {
      method: 'POST',
      body: json(body),
    }),
  updateCategory: (id: string, body: { name?: string; position?: number }) =>
    request<{ category: ChannelCategory }>(`/categories/${id}`, {
      method: 'PATCH',
      body: json(body),
    }),
  deleteCategory: (id: string) =>
    request<{ ok: true }>(`/categories/${id}`, { method: 'DELETE' }),

  channelPermissions: (id: string) =>
    request<{
      overrides: ChannelOverride[];
      me: { bits: number; permissions: string[] };
    }>(`/channels/${id}/permissions`),
  saveChannelPermissions: (
    id: string,
    body: { roleId: string; allow: string[]; deny: string[] },
  ) =>
    request<{ ok: true }>(`/channels/${id}/permissions`, {
      method: 'PUT',
      body: json(body),
    }),
};
