import type { BotListing, Guild, Hangout, HangoutMessage } from '../types';
import { json, request } from './core';

export const communityApi = {
  hangouts: () => request<{ hangouts: Hangout[] }>('/hangouts'),
  createHangout: (body: { name: string; memberIds: string[] }) =>
    request<{ hangout: Hangout }>('/hangouts', { method: 'POST', body: json(body) }),
  hangoutMessages: (id: string) =>
    request<{ messages: HangoutMessage[] }>(`/hangouts/${id}/messages`),
  sendHangout: (id: string, content: string) =>
    request<{ message: HangoutMessage }>(`/hangouts/${id}/messages`, {
      method: 'POST',
      body: json({ content }),
    }),

  discordPreview: (body: { guildId: string; token: string }) =>
    request<{
      preview: {
        guildId: string;
        name: string;
        iconUrl: string | null;
        categories: { name: string; position: number }[];
        channels: { name: string; type: 'text' | 'voice'; topic: string; position: number }[];
        roles: { name: string; color: string; position: number }[];
        emojis: { name: string; url: string }[];
        warnings: string[];
        counts: { categories: number; channels: number; roles: number; emojis: number };
      };
    }>('/import/discord/preview', { method: 'POST', body: json(body) }),
  discordImport: (body: { guildId: string; token: string }) =>
    request<{
      guild: Guild;
      counts: { categories: number; channels: number; roles: number };
      warnings: string[];
    }>('/import/discord', { method: 'POST', body: json(body) }),

  botDirectory: () => request<{ bots: BotListing[] }>('/bots/directory'),
  setBotListing: (id: string, body: { listed?: boolean; description?: string }) =>
    request<{ bot: BotListing }>(`/bots/${id}/listing`, { method: 'PATCH', body: json(body) }),
};
