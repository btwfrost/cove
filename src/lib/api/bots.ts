import { json, request } from './core';

type BotView = {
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
  intents: number;
  oauth: { clientId: string; redirectUris: string[]; hasSecret: boolean };
  servers: { id: string; name: string }[];
};

export type OAuthAuthorizeInfo = {
  bot: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    bio: string | null;
    scopes: string[];
  };
  scopes: string[];
  redirectUri: string;
  state: string;
  guildId: string | null;
  guilds: { id: string; name: string }[];
};

export const botsApi = {
  developerBots: () =>
    request<{
      bots: BotView[];
      servers: { id: string; name: string }[];
    }>('/bots'),
  createBot: (
    name: string,
    username: string,
    scopes: string[] = ['read', 'write'],
    intents = 3,
  ) =>
    request<{
      bot: BotView;
      token: string;
      clientSecret: string;
    }>('/bots', { method: 'POST', body: json({ name, username, scopes, intents }) }),
  updateBot: (
    id: string,
    body: {
      displayName?: string;
      bio?: string;
      avatarMediaId?: string | null;
      bannerMediaId?: string | null;
    },
  ) => request<{ bot: BotView }>(`/bots/${id}`, { method: 'PATCH', body: json(body) }),
  rotateBotToken: (id: string) =>
    request<{ token: string }>(`/bots/${id}/token`, { method: 'POST' }),
  rotateBotSecret: (id: string) =>
    request<{ clientSecret: string }>(`/bots/${id}/secret`, { method: 'POST' }),
  updateBotOAuth: (id: string, redirectUris: string[]) =>
    request<{ bot: BotView }>(`/bots/${id}/oauth`, {
      method: 'PATCH',
      body: json({ redirectUris }),
    }),
  updateBotIntents: (id: string, intents: number) =>
    request<{ bot: BotView; intents: number; names: string[] }>(`/bots/${id}/intents`, {
      method: 'PATCH',
      body: json({ intents }),
    }),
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
  oauthInfo: (params: Record<string, string>) =>
    request<OAuthAuthorizeInfo>(`/oauth2/authorize?${new URLSearchParams(params)}`),
  oauthApprove: (body: {
    clientId: string;
    guildId: string;
    scopes: string[];
    redirectUri: string;
    state: string;
  }) =>
    request<{
      ok: true;
      redirectUrl: string;
      botId: string;
      guildId: string;
      scopes: string[];
      alreadyInstalled: boolean;
    }>('/oauth2/authorize', { method: 'POST', body: json(body) }),
};
