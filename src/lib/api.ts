import type { Bootstrap, Channel, Guild, Message, User } from './types';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    ...options,
  });
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : 'Something went wrong.';
    throw new ApiError(response.status, message);
  }
  return payload as T;
}

const json = (body: unknown) => JSON.stringify(body);

export const api = {
  me: () => request<{ user: User }>('/me'),
  bootstrap: () => request<Bootstrap>('/bootstrap'),
  config: () => request<{ turnstileSiteKey: string; siteOrigin: string | null }>('/config'),

  register: (body: {
    username: string;
    displayName: string;
    password: string;
    turnstileToken?: string;
  }) => request<{ user: User }>('/auth/register', { method: 'POST', body: json(body) }),
  login: (body: { username: string; password: string }) =>
    request<{ user: User }>('/auth/login', { method: 'POST', body: json(body) }),
  logout: () => request<{ ok: true }>('/auth/logout', { method: 'POST' }),

  updateMe: (body: { displayName?: string; status?: string }) =>
    request<{ user: User }>('/me', { method: 'PATCH', body: json(body) }),

  createGuild: (body: { name: string; iconColor?: string }) =>
    request<{ guild: Guild }>('/guilds', { method: 'POST', body: json(body) }),
  updateGuild: (id: string, body: { name?: string; iconColor?: string }) =>
    request<{ guild: Guild }>(`/guilds/${id}`, { method: 'PATCH', body: json(body) }),
  deleteGuild: (id: string) => request<{ ok: true }>(`/guilds/${id}`, { method: 'DELETE' }),
  leaveGuild: (id: string) => request<{ ok: true }>(`/guilds/${id}/leave`, { method: 'POST' }),
  invite: (id: string) => request<{ code: string }>(`/guilds/${id}/invite`, { method: 'POST' }),
  joinInvite: (code: string) => request<{ guild: Guild }>(`/invites/${code}`, { method: 'POST' }),

  createChannel: (guildId: string, body: { name: string; type: 'text' | 'voice' }) =>
    request<{ channel: Channel }>(`/guilds/${guildId}/channels`, {
      method: 'POST',
      body: json(body),
    }),
  updateChannel: (id: string, body: { name?: string; topic?: string }) =>
    request<{ channel: Channel }>(`/channels/${id}`, { method: 'PATCH', body: json(body) }),
  deleteChannel: (id: string) => request<{ ok: true }>(`/channels/${id}`, { method: 'DELETE' }),

  messages: (channelId: string, before?: number) =>
    request<{ messages: Message[]; hasMore: boolean }>(
      `/channels/${channelId}/messages${before ? `?before=${before}` : ''}`,
    ),
  sendMessage: (channelId: string, body: { content: string; id: string }) =>
    request<{ message: Message }>(`/channels/${channelId}/messages`, {
      method: 'POST',
      body: json(body),
    }),
  editMessage: (id: string, content: string) =>
    request<{ message: Message }>(`/messages/${id}`, { method: 'PATCH', body: json({ content }) }),
  deleteMessage: (id: string) => request<{ ok: true }>(`/messages/${id}`, { method: 'DELETE' }),
  react: (id: string, emoji: string) =>
    request<{ message: Message }>(`/messages/${id}/reactions`, {
      method: 'POST',
      body: json({ emoji }),
    }),

  markRead: (channelId: string, at: number) =>
    request<{ ok: true }>(`/channels/${channelId}/read`, { method: 'POST', body: json({ at }) }),
  typing: (channelId: string) =>
    request<{ ok: true }>(`/channels/${channelId}/typing`, { method: 'POST' }),
};
