import type {
  AuditEntry,
  AutoModAction,
  AutoModKind,
  AutoModRule,
  DirectoryServer,
  EmailInvite,
  Guild,
  GuildBan,
  GuildEvent,
  GuildEventRsvp,
  GuildMember,
  GuildOnboarding,
  GuildOnboardingQuestion,
  GuildReviewRequest,
  GuildRule,
  GuildSound,
  GuildWelcome,
  User,
  Webhook,
} from '../types';
import { json, request } from './core';

export const guildsApi = {
  createGuild: (body: { name: string; iconColor?: string }) =>
    request<{ guild: Guild }>('/guilds', { method: 'POST', body: json(body) }),
  updateGuild: (
    id: string,
    body: {
      name?: string;
      iconColor?: string;
      iconMediaId?: string | null;
      bannerMediaId?: string | null;
      welcomeChannelId?: string | null;
      welcomeMessage?: string;
    },
  ) =>
    request<{ guild: Guild }>(`/guilds/${id}`, { method: 'PATCH', body: json(body) }),
  guildSettings: (id: string) =>
    request<{
      guild: Guild;
      invites: {
        code: string;
        uses: number;
        createdAt: number;
        maxUses: number | null;
        expiresAt: number | null;
      }[];
    }>(`/guilds/${id}/settings`),
  createInvite: (id: string, body: { maxUses: number; expiresInHours: number }) =>
    request<{
      invite: {
        code: string;
        uses: number;
        createdAt: number;
        maxUses: number | null;
        expiresAt: number | null;
      };
    }>(`/guilds/${id}/invites`, { method: 'POST', body: json(body) }),
  templates: () =>
    request<{ templates: { id: string; name: string; createdAt: number }[] }>('/templates'),
  saveTemplate: (id: string) =>
    request<{ template: { id: string; name: string; createdAt: number } }>(
      `/guilds/${id}/template`,
      { method: 'POST', body: json({}) },
    ),
  applyTemplate: (templateId: string) =>
    request<{ guild: Guild }>(`/templates/${templateId}/apply`, { method: 'POST' }),
  revokeInvite: (guildId: string, code: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/invites/${code}`, { method: 'DELETE' }),
  rotateInvite: (id: string) =>
    request<{ code: string }>(`/guilds/${id}/invite`, { method: 'POST', body: json({ rotate: true }) }),
  deleteGuild: (id: string) => request<{ ok: true }>(`/guilds/${id}`, { method: 'DELETE' }),
  leaveGuild: (id: string) => request<{ ok: true }>(`/guilds/${id}/leave`, { method: 'POST' }),
  invite: (id: string) => request<{ code: string }>(`/guilds/${id}/invite`, { method: 'POST' }),
  markInviteShared: () => request<{ ok: true; at: number }>('/invites/shared', { method: 'POST' }),
  inviteInfo: (code: string) =>
    request<{
      guild: { id: string; name: string; iconColor: string; memberCount: number };
      alreadyMember: boolean;
    }>(`/invites/${code}`),
  setMemberRole: (guildId: string, userId: string, role: 'admin' | 'member') =>
    request<{ ok: true; member: User & { role: string } }>(`/guilds/${guildId}/members/${userId}`, {
      method: 'PATCH',
      body: json({ role }),
    }),
  kickMember: (guildId: string, userId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/members/${userId}`, { method: 'DELETE' }),
  setMemberNickname: (guildId: string, userId: string, nickname: string | null) =>
    request<{ ok: true; nickname: string | null; member: GuildMember }>(
      `/guilds/${guildId}/members/${userId}/nickname`,
      { method: 'PATCH', body: json({ nickname }) },
    ),
  automodRules: (guildId: string) =>
    request<{ rules: AutoModRule[] }>(`/guilds/${guildId}/automod`),
  createAutomodRule: (
    guildId: string,
    body: {
      name: string;
      kind: AutoModKind;
      words?: string[];
      threshold?: number;
      action: AutoModAction;
      timeoutMinutes?: number | null;
      enabled?: boolean;
    },
  ) =>
    request<{ rule: AutoModRule }>(`/guilds/${guildId}/automod`, {
      method: 'POST',
      body: json(body),
    }),
  updateAutomodRule: (
    guildId: string,
    ruleId: string,
    body: Partial<{
      name: string;
      kind: AutoModKind;
      words: string[];
      threshold: number;
      action: AutoModAction;
      timeoutMinutes: number | null;
      enabled: boolean;
    }>,
  ) =>
    request<{ rule: AutoModRule }>(`/guilds/${guildId}/automod/${ruleId}`, {
      method: 'PATCH',
      body: json(body),
    }),
  deleteAutomodRule: (guildId: string, ruleId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/automod/${ruleId}`, { method: 'DELETE' }),
  events: (guildId: string) =>
    request<{ events: GuildEvent[] }>(`/guilds/${guildId}/events`),
  createEvent: (
    guildId: string,
    body: {
      title: string;
      description?: string;
      location?: string;
      channelId?: string | null;
      startsAt: number;
      endsAt: number;
    },
  ) =>
    request<{ event: GuildEvent }>(`/guilds/${guildId}/events`, {
      method: 'POST',
      body: json(body),
    }),
  updateEvent: (
    guildId: string,
    eventId: string,
    body: Partial<{
      title: string;
      description: string;
      location: string;
      channelId: string | null;
      startsAt: number;
      endsAt: number;
    }>,
  ) =>
    request<{ event: GuildEvent }>(`/guilds/${guildId}/events/${eventId}`, {
      method: 'PATCH',
      body: json(body),
    }),
  deleteEvent: (guildId: string, eventId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/events/${eventId}`, { method: 'DELETE' }),
  rsvpEvent: (guildId: string, eventId: string, status: GuildEventRsvp) =>
    request<{ event: GuildEvent }>(`/guilds/${guildId}/events/${eventId}/rsvp`, {
      method: 'PUT',
      body: json({ status }),
    }),
  clearEventRsvp: (guildId: string, eventId: string) =>
    request<{ event: GuildEvent }>(`/guilds/${guildId}/events/${eventId}/rsvp`, {
      method: 'DELETE',
    }),
  timeoutMember: (
    guildId: string,
    userId: string,
    minutes: number,
    reason?: string,
  ) =>
    request<{ ok: true; timeoutUntil: number | null }>(
      `/guilds/${guildId}/members/${userId}/timeout`,
      { method: 'PATCH', body: json({ minutes, reason: reason ?? '' }) },
    ),
  banMember: (guildId: string, userId: string, reason?: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/bans/${userId}`, {
      method: 'PUT',
      body: json({ reason: reason ?? '' }),
    }),
  guildBans: (guildId: string) =>
    request<{ bans: GuildBan[] }>(`/guilds/${guildId}/bans`),
  unbanMember: (guildId: string, userId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/bans/${userId}`, { method: 'DELETE' }),
  auditLog: (guildId: string, before?: number) =>
    request<{ entries: AuditEntry[] }>(
      `/guilds/${guildId}/audit${before ? `?before=${before}` : ''}`,
    ),
  transferOwnership: (guildId: string, userId: string) =>
    request<{ ok: true; guild: Guild }>(`/guilds/${guildId}/transfer`, {
      method: 'POST',
      body: json({ userId }),
    }),
  joinInvite: (code: string) => request<{ guild: Guild }>(`/invites/${code}`, { method: 'POST' }),
  directory: () => request<{ servers: DirectoryServer[] }>('/directory'),
  joinDirectory: (id: string) =>
    request<{ guild: Guild }>(`/directory/${id}/join`, { method: 'POST' }),
  setDirectory: (id: string, body: { listed: boolean; blurb?: string; tags?: string[] }) =>
    request<{ guild: Guild }>(`/guilds/${id}/directory`, {
      method: 'PATCH',
      body: json(body),
    }),

  emailInvites: (guildId: string) =>
    request<{ invites: EmailInvite[] }>(`/guilds/${guildId}/email-invites`),
  createEmailInvite: (guildId: string, email: string) =>
    request<{ invite: EmailInvite }>(`/guilds/${guildId}/email-invites`, {
      method: 'POST',
      body: json({ email }),
    }),
  cancelEmailInvite: (guildId: string, id: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/email-invites/${id}`, { method: 'DELETE' }),
  emailInvitePreview: (code: string) =>
    request<{ guildName: string; inviter: string; joined: boolean }>(`/invite-email/${code}`),
  acceptEmailInvite: (code: string) =>
    request<{ guild: Guild; alreadyMember?: boolean }>(`/invite-email/${code}/accept`, {
      method: 'POST',
    }),
  guildSounds: (guildId: string) =>
    request<{ sounds: (GuildSound & { createdAt: number })[] }>(`/guilds/${guildId}/sounds`),
  addGuildSound: (guildId: string, body: { name: string; mediaId: string }) =>
    request<{ sound: GuildSound }>(`/guilds/${guildId}/sounds`, {
      method: 'POST',
      body: json(body),
    }),
  deleteGuildSound: (guildId: string, soundId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/sounds/${soundId}`, { method: 'DELETE' }),
  guildOnboarding: (guildId: string) =>
    request<GuildOnboarding>(`/guilds/${guildId}/onboarding`),
  saveOnboardingRules: (guildId: string, rules: { title: string; description: string }[]) =>
    request<{ rules: GuildRule[] }>(`/guilds/${guildId}/onboarding/rules`, {
      method: 'PUT',
      body: json({ rules }),
    }),
  saveOnboardingQuestions: (
    guildId: string,
    questions: { prompt: string; options: string[] }[],
  ) =>
    request<{ questions: GuildOnboardingQuestion[] }>(`/guilds/${guildId}/onboarding/questions`, {
      method: 'PUT',
      body: json({ questions }),
    }),
  setScreening: (
    guildId: string,
    changes: { screeningEnabled?: boolean; reviewEnabled?: boolean },
  ) =>
    request<{ screeningEnabled: boolean; reviewEnabled: boolean }>(
      `/guilds/${guildId}/onboarding`,
      {
        method: 'PATCH',
        body: json(changes),
      },
    ),
  guildWelcome: (guildId: string) => request<GuildWelcome>(`/guilds/${guildId}/welcome`),
  saveGuildWelcome: (
    guildId: string,
    body: {
      enabled: boolean;
      description: string;
      channels: { channelId: string; description: string }[];
    },
  ) =>
    request<GuildWelcome>(`/guilds/${guildId}/welcome`, { method: 'PUT', body: json(body) }),
  guildWebhooks: (guildId: string) =>
    request<{ webhooks: Webhook[] }>(`/guilds/${guildId}/webhooks`),
  createWebhook: (guildId: string, body: { name: string; channelId: string }) =>
    request<{ webhook: Webhook; url: string }>(`/guilds/${guildId}/webhooks`, {
      method: 'POST',
      body: json(body),
    }),
  rotateWebhook: (guildId: string, webhookId: string) =>
    request<{ url: string }>(`/guilds/${guildId}/webhooks/${webhookId}/rotate`, {
      method: 'POST',
      body: json({}),
    }),
  deleteWebhook: (guildId: string, webhookId: string) =>
    request<{ ok: true }>(`/guilds/${guildId}/webhooks/${webhookId}`, { method: 'DELETE' }),
  acceptOnboarding: (guildId: string, answers: { questionId: string; optionIndex: number }[]) =>
    request<{ ok: true; accepted: boolean; pending?: boolean }>(
      `/guilds/${guildId}/onboarding/accept`,
      {
        method: 'POST',
        body: json({ answers }),
      },
    ),
  guildReviewQueue: (guildId: string) =>
    request<{ requests: GuildReviewRequest[] }>(`/guilds/${guildId}/onboarding/review`),
  approveReview: (guildId: string, userId: string) =>
    request<{ ok: true; approved: boolean }>(
      `/guilds/${guildId}/onboarding/review/${userId}/approve`,
      { method: 'POST' },
    ),
  denyReview: (guildId: string, userId: string) =>
    request<{ ok: true; denied: boolean }>(
      `/guilds/${guildId}/onboarding/review/${userId}/deny`,
      { method: 'POST' },
    ),
};
