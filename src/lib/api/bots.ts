import { json, request } from './core';

export const botsApi = {
  developerBots: () =>
    request<{
      bots: {
        id: string;
        username: string;
        displayName: string;
        avatarColor: string;
        avatarUrl: string | null;
        bannerUrl: string | null;
        bio: string | null;
        ownerId: string;
        createdAt: number;
        scopes: string[];
        servers: { id: string; name: string }[];
      }[];
      servers: { id: string; name: string }[];
    }>('/bots'),
  createBot: (name: string, username: string, scopes: string[] = ['read', 'write']) =>
    request<{
      bot: {
        id: string;
        username: string;
        displayName: string;
        avatarColor: string;
        avatarUrl: string | null;
        bannerUrl: string | null;
        bio: string | null;
        ownerId: string;
        createdAt: number;
        scopes: string[];
        servers: { id: string; name: string }[];
      };
      token: string;
    }>('/bots', { method: 'POST', body: json({ name, username, scopes }) }),
  updateBot: (
    id: string,
    body: {
      displayName?: string;
      bio?: string;
      avatarMediaId?: string | null;
      bannerMediaId?: string | null;
    },
  ) =>
    request<{
      bot: {
        id: string;
        username: string;
        displayName: string;
        avatarColor: string;
        avatarUrl: string | null;
        bannerUrl: string | null;
        bio: string | null;
        ownerId: string;
        createdAt: number;
        scopes: string[];
        servers: { id: string; name: string }[];
      };
    }>(`/bots/${id}`, { method: 'PATCH', body: json(body) }),
  rotateBotToken: (id: string) =>
    request<{ token: string }>(`/bots/${id}/token`, { method: 'POST' }),
  deleteBot: (id: string) => request<void>(`/bots/${id}`, { method: 'DELETE' }),
  addBotToServer: (id: string, guildId: string) =>
    request<{ servers: { id: string; name: string }[] }>(`/bots/${id}/servers`, {
      method: 'POST',
      body: json({ guildId }),
    }),
  removeBotFromServer: (id: string, guildId: string) =>
    request<{ servers: { id: string; name: string }[] }>(`/bots/${id}/servers/${guildId}`, {
      method: 'DELETE',
    }),
};
