import type { Appearance } from '../theme';
import type {
  AccountSession,
  Bootstrap,
  MessageDraft,
  ScheduledMessage,
  ServerLayout,
  User,
} from '../types';
import { json, request } from './core';

export const accountApi = {
  me: () => request<{ user: User }>('/me'),
  bootstrap: (channelId?: string, withMessages = true) => {
    const params = new URLSearchParams();
    if (channelId) params.set('channel', channelId);
    if (!withMessages) params.set('messages', '0');
    const query = params.toString();
    return request<Bootstrap>(`/bootstrap${query ? `?${query}` : ''}`);
  },
  config: () =>
    request<{
      turnstileSiteKey: string;
      siteOrigin: string | null;
      supportEmail?: string;
      operatorName?: string;
      emailSignup?: boolean;
      desktopVersion?: string;
      desktopMinimum?: string;
      downloadUrl?: string;
      rustDesktopVersion?: string;
      rustDownloadUrl?: string;
      desktopOutdated?: boolean;
    }>('/config'),

  updateMe: (body: {
    displayName?: string;
    status?: string;
    accent?: string;
    bio?: string;
    customStatusText?: string | null;
    customStatusEmoji?: string | null;
    avatarMediaId?: string | null;
    bannerMediaId?: string | null;
    backgroundMediaId?: string | null;
  }) => request<{ user: User }>('/me', { method: 'PATCH', body: json(body) }),

  dismissOnboarding: () =>
    request<{ ok: true }>('/me/onboarding/dismiss', { method: 'POST' }),

  /** Save the theme, background and dim level to this account for every device. */
  saveAppearance: (appearance: Appearance) =>
    request<{ appearance: Appearance }>('/account/appearance', {
      method: 'PUT',
      body: json({ appearance }),
    }),

  /** Save server folders and order to this account for every device. */
  saveServerLayout: (serverLayout: ServerLayout) =>
    request<{ serverLayout: ServerLayout }>('/account/server-layout', {
      method: 'PUT',
      body: json({ serverLayout }),
    }),

  sessions: () =>
    request<{ sessions: AccountSession[]; logins: { id: string; device: string; at: number }[] }>(
      '/account/sessions',
    ),
  signOutSession: (id: string) =>
    request<{ ok: true }>(`/account/sessions/${id}`, { method: 'DELETE' }),
  signOutOtherSessions: () =>
    request<{ ok: true; signedOut: number }>('/account/sessions', { method: 'DELETE' }),

  drafts: () => request<{ drafts: MessageDraft[] }>('/drafts'),
  saveDraft: (scope: string, content: string) =>
    request<{ ok: true; saved: boolean }>('/drafts', { method: 'PUT', body: json({ scope, content }) }),
  scheduled: () => request<{ scheduled: ScheduledMessage[] }>('/scheduled'),
  scheduleMessage: (body: {
    scope: 'channel' | 'dm';
    targetId: string;
    content: string;
    sendAt: number;
  }) => request<{ scheduled: ScheduledMessage }>('/scheduled', { method: 'POST', body: json(body) }),
  cancelScheduled: (id: string) =>
    request<{ ok: true }>(`/scheduled/${id}`, { method: 'DELETE' }),

  deleteAccount: (password: string, confirm: string) =>
    request<{ ok: true }>('/account', { method: 'DELETE', body: json({ password, confirm }) }),
};
