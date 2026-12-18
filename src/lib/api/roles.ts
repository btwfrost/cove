import type { GuildEmoji, GuildRole, GuildSticker, PermissionName } from '../types';
import { json, request } from './core';

export const rolesApi = {
  guildRoles: (guildId: string) =>
    request<{ roles: GuildRole[] }>(`/guilds/${guildId}/roles`),
  createRole: (
    guildId: string,
    body: { name: string; color: string; permissions: PermissionName[]; hoist?: boolean },
  ) =>
    request<{ role: GuildRole }>(`/guilds/${guildId}/roles`, { method: 'POST', body: json(body) }),
  updateRole: (
    guildId: string,
    roleId: string,
    body: { name?: string; color?: string; permissions?: PermissionName[]; hoist?: boolean },
  ) =>
    request<{ role: GuildRole }>(`/guilds/${guildId}/roles/${roleId}`, {
      method: 'PATCH',
      body: json(body),
    }),
  deleteRole: (guildId: string, roleId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/roles/${roleId}`, { method: 'DELETE' }),
  reorderRoles: (guildId: string, ids: string[]) =>
    request<{ ok: true; ids: string[] }>(`/guilds/${guildId}/roles/order`, {
      method: 'PUT',
      body: json({ ids }),
    }),
  setMemberRoles: (guildId: string, userId: string, roleIds: string[]) =>
    request<{ ok: true; roleIds: string[] }>(`/guilds/${guildId}/members/${userId}/roles`, {
      method: 'PUT',
      body: json({ roleIds }),
    }),

  guildEmojis: (guildId: string) =>
    request<{ emojis: (GuildEmoji & { createdAt: number })[] }>(`/guilds/${guildId}/emojis`),
  addGuildEmoji: (guildId: string, body: { name: string; mediaId: string }) =>
    request<{ emoji: GuildEmoji }>(`/guilds/${guildId}/emojis`, {
      method: 'POST',
      body: json(body),
    }),
  renameGuildEmoji: (guildId: string, emojiId: string, name: string) =>
    request<{ ok: true; name: string }>(`/guilds/${guildId}/emojis/${emojiId}`, {
      method: 'PATCH',
      body: json({ name }),
    }),
  reorderGuildEmojis: (guildId: string, ids: string[]) =>
    request<{ ok: true }>(`/guilds/${guildId}/emojis/order`, {
      method: 'PUT',
      body: json({ ids }),
    }),
  deleteGuildEmoji: (guildId: string, emojiId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/emojis/${emojiId}`, { method: 'DELETE' }),

  guildStickers: (guildId: string) =>
    request<{ stickers: (GuildSticker & { createdAt: number })[] }>(`/guilds/${guildId}/stickers`),
  addGuildSticker: (guildId: string, body: { name: string; description?: string; mediaId: string }) =>
    request<{ sticker: GuildSticker }>(`/guilds/${guildId}/stickers`, {
      method: 'POST',
      body: json(body),
    }),
  deleteGuildSticker: (guildId: string, stickerId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/stickers/${stickerId}`, { method: 'DELETE' }),
};
