import type { Appearance } from './theme';
import type {
  AccountSession,
  AuditEntry,
  BotListing,
  Bootstrap,
  Channel,
  ChannelCategory,
  ChannelOverride,
  DirectMessage,
  DirectoryServer,
  DmInvite,
  DmInviteLink,
  DmNotifyPref,
  DmSummary,
  MessageDraft,
  MissedCall,
  ReportContext,
  ScheduledMessage,
  EmailInvite,
  Friends,
  Guild,
  GuildEmoji,
  Hangout,
  HangoutMessage,
  GuildBan,
  GuildRole,
  Message,
  PermissionName,
  PinnedMessage,
  ReactionRole,
  SavedMessage,
  SearchUser,
  ServerLayout,
  User,
} from './types';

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
      desktopOutdated?: boolean;
    }>('/config'),

  report: (body: {
    userId?: string;
    messageId?: string;
    dmMessageId?: string;
    dmId?: string;
    reason: 'spam' | 'harassment' | 'hate' | 'sexual' | 'violence' | 'scam' | 'other';
    note?: string;
  }) => request<{ ok: true }>('/reports', { method: 'POST', body: json(body) }),
  operatorReports: () =>
    request<{
      reports: {
        id: string;
        reason: string;
        note: string | null;
        createdAt: number;
        handled: boolean;
        reporter: { id: string; username: string; displayName: string };
        target: { id: string; username: string; displayName: string } | null;
        guildName: string | null;
        dmName: string | null;
        context: ReportContext | null;
        operatorNote: string | null;
      }[];
    }>('/reports'),
  markReport: (id: string, body: { handled?: boolean; operatorNote?: string | null }) =>
    request<{ ok: true; handled: boolean; operatorNote: string | null }>(`/reports/${id}`, {
      method: 'PATCH',
      body: json(body),
    }),
  operatorContact: () =>
    request<{
      messages: {
        id: string;
        topic: string;
        message: string;
        createdAt: number;
        handled: boolean;
        user: { id: string; username: string; displayName: string };
      }[];
    }>('/contact'),
  markContact: (id: string, handled: boolean) =>
    request<{ ok: true; handled: boolean }>(`/contact/${id}`, {
      method: 'PATCH',
      body: json({ handled }),
    }),
  operatorDirectory: () =>
    request<{
      servers: {
        id: string;
        name: string;
        blurb: string;
        memberCount: number;
        blocked: boolean;
        owner: { id: string; username: string; displayName: string };
      }[];
    }>('/admin/directory'),
  removeFromDirectory: (guildId: string) =>
    request<{ ok: true; guildId: string }>(`/admin/directory/${guildId}/remove`, {
      method: 'POST',
    }),
  restoreDirectory: (guildId: string) =>
    request<{ ok: true; guildId: string }>(`/admin/directory/${guildId}/restore`, {
      method: 'POST',
    }),

  myReports: () =>
    request<{ reports: { id: string; reason: string; createdAt: number; status: string }[] }>(
      '/reports/mine',
    ),

  register: (body: {
    username: string;
    displayName: string;
    password: string;
    email?: string;
    turnstileToken?: string;
  }) =>
    request<{
      user?: User;
      verify?: boolean;
      username?: string;
      email?: string;
      debugCode?: string;
    }>('/auth/register', { method: 'POST', body: json(body) }),
  verifyEmail: (body: { username: string; code: string }) =>
    request<{ user?: User; twoFactor?: boolean; challenge?: string }>('/auth/verify-email', {
      method: 'POST',
      body: json(body),
    }),
  resendEmailCode: (username: string) =>
    request<{ ok: true; debugCode?: string }>('/auth/resend-code', {
      method: 'POST',
      body: json({ username }),
    }),
  login: (body: { username: string; password: string; turnstileToken?: string }) =>
    request<{
      user?: User;
      twoFactor?: boolean;
      challenge?: string;
      verifyEmail?: boolean;
      username?: string;
      email?: string;
    }>('/auth/login', {
      method: 'POST',
      body: json(body),
    }),
  loginTwoFactor: (body: { challenge: string; code: string }) =>
    request<{ user: User }>('/auth/2fa', { method: 'POST', body: json(body) }),
  forgotPassword: (identifier: string) =>
    request<{ ok: true; message: string }>('/auth/forgot-password', {
      method: 'POST',
      body: json({ identifier }),
    }),
  resetPassword: (body: { identifier: string; code: string; password: string }) =>
    request<{ ok: true; message: string }>('/auth/reset-password', {
      method: 'POST',
      body: json(body),
    }),
  recoveryReset: (body: { identifier: string; code: string; password: string }) =>
    request<{ ok: true; message: string; twoFactorRequired: boolean }>('/auth/recovery', {
      method: 'POST',
      body: json(body),
    }),
  logout: () => request<{ ok: true }>('/auth/logout', { method: 'POST' }),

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

  changeEmail: (body: { email: string; password: string; code?: string }) =>
    request<{ ok: true; pendingEmail: string; debugCode?: string }>('/me/email', {
      method: 'POST',
      body: json(body),
    }),
  resendEmailChange: () =>
    request<{ ok: true; pendingEmail: string; debugCode?: string }>('/me/email/resend', {
      method: 'POST',
    }),
  cancelEmailChange: () => request<{ ok: true }>('/me/email', { method: 'DELETE' }),
  verifyEmailChange: (code: string) =>
    request<{ user: User }>('/me/email/verify', { method: 'POST', body: json({ code }) }),
  changePassword: (body: {
    currentPassword: string;
    newPassword: string;
    code?: string;
  }) => request<{ ok: true }>('/me/password', { method: 'POST', body: json(body) }),
  recoveryCodeStatus: () =>
    request<{ count: number; createdAt: number | null }>('/me/recovery-codes'),
  createRecoveryCodes: (body: { password: string; code?: string }) =>
    request<{ codes: string[]; createdAt: number }>('/me/recovery-codes', {
      method: 'POST',
      body: json(body),
    }),

  /** Sends any file as a download attachment. The server keeps the name. */
  uploadFile: async (file: File) => {
    const name = encodeURIComponent(file.name.slice(0, 120));
    const response = await fetch(`/api/media?kind=file&name=${name}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
    const text = await response.text();
    let payload: { media?: { id: string; url: string; name?: string; size?: number }; error?: string } = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = {};
      }
    }
    if (!response.ok || !payload.media) {
      throw new ApiError(response.status, payload.error ?? 'Could not upload that file.');
    }
    return payload as { media: { id: string; url: string; name?: string; size?: number } };
  },

  /** Sends the raw image or video bytes. The server checks the type and the size. */
  uploadImage: async (
    file: Blob,
    kind:
      | 'avatar'
      | 'banner'
      | 'icon'
      | 'message'
      | 'video'
      | 'background'
      | 'bot-avatar'
      | 'bot-banner'
      | 'emoji',
  ) => {
    const response = await fetch(`/api/media?kind=${kind}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
    const text = await response.text();
    let payload: { media?: { id: string; url: string }; error?: string } = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = {};
      }
    }
    if (!response.ok || !payload.media) {
      throw new ApiError(response.status, payload.error ?? 'Could not upload that picture.');
    }
    return payload as { media: { id: string; url: string } };
  },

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

  status: () =>
    request<{
      ok: boolean;
      version: string;
      region: string;
      regionName: string;
      servers: {
        code: string;
        name: string;
        blurb: string;
        here: boolean;
        state: 'up' | 'down' | 'unknown';
        rttMs: number | null;
      }[];
      checkedServers: number;
      totalServers: number;
      uptimeSeconds: number;
      database: 'up' | 'down' | 'not checked';
      data: { users: number; guilds: number; messages: number } | null;
      /** When the boot snapshot was taken, or null if it failed. */
      countsAt: number | null;
      socket: { connections: number };
      voiceRooms: number;
      email: {
        state: 'ok' | 'inactive' | 'failed' | 'off' | 'error';
        lastSend: { ok: boolean; at: number; error?: string } | null;
        checkedAt: number;
      };
      checkedAt: number;
    }>('/status'),

  /** Private message to the operator. Never shown to other users. */
  contact: (body: { topic: string; message: string }) =>
    request<{ ok: true }>('/contact', { method: 'POST', body: json(body) }),

  friends: () => request<Friends>('/friends'),
  blocked: () => request<{ blocked: { user: User; at: number }[] }>('/blocks'),
  blockUser: (userId: string) =>
    request<{ ok: true }>(`/blocks/${userId}`, { method: 'POST' }),
  unblockUser: (userId: string) =>
    request<{ ok: true }>(`/blocks/${userId}`, { method: 'DELETE' }),
  requestFriend: (username: string) =>
    request<{ request: { user: User } }>('/friends/request', {
      method: 'POST',
      body: json({ username }),
    }),
  acceptFriend: (userId: string) =>
    request<{ ok: true }>('/friends/accept', { method: 'POST', body: json({ userId }) }),
  declineFriend: (userId: string) =>
    request<{ ok: true }>('/friends/decline', { method: 'POST', body: json({ userId }) }),
  removeFriend: (userId: string) =>
    request<{ ok: true }>(`/friends/${userId}`, { method: 'DELETE' }),
  searchUsers: (q: string) =>
    request<{ users: SearchUser[] }>(`/users/search?q=${encodeURIComponent(q)}`),

  openDm: (userId: string) =>
    request<{ dm: DirectMessage }>('/dms', { method: 'POST', body: json({ userId }) }),
  createGroupDm: (userIds: string[], name?: string) =>
    request<{ dm: DirectMessage; unread?: number }>('/dms/group', {
      method: 'POST',
      body: json({ userIds, name }),
    }),
  renameDm: (dmId: string, name: string) =>
    request<{ dm: DirectMessage; unread?: number }>(`/dms/${dmId}`, {
      method: 'PATCH',
      body: json({ name }),
    }),
  addDmMembers: (dmId: string, userIds: string[]) =>
    request<{ dm: DirectMessage; unread?: number }>(`/dms/${dmId}/members`, {
      method: 'POST',
      body: json({ userIds }),
    }),
  removeDmMember: (dmId: string, userId: string) =>
    request<{ ok?: true; dm?: DirectMessage; unread?: number }>(
      `/dms/${dmId}/members/${userId}`,
      { method: 'DELETE' },
    ),
  dms: () => request<{ dms: DmSummary[] }>('/dms'),
  dmMessages: (dmId: string) =>
    request<{ messages: Message[] }>(`/dms/${dmId}/messages`),
  sendDm: (dmId: string, body: { content: string; id: string; mediaIds?: string[] }) =>
    request<{ message: Message }>(`/dms/${dmId}/messages`, { method: 'POST', body: json(body) }),
  editDm: (dmId: string, messageId: string, content: string) =>
    request<{ message: Message }>(`/dms/${dmId}/messages/${messageId}`, {
      method: 'PATCH',
      body: json({ content }),
    }),
  deleteDm: (dmId: string, messageId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/messages/${messageId}`, { method: 'DELETE' }),
  markDmRead: (dmId: string, at: number) =>
    request<{ ok: true }>(`/dms/${dmId}/read`, { method: 'POST', body: json({ at }) }),
  dmTyping: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/typing`, { method: 'POST' }),
  declineCall: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/decline-call`, { method: 'POST' }),

  dmNotify: (dmId: string) => request<DmNotifyPref>(`/dms/${dmId}/notify`),
  setDmNotify: (dmId: string, pref: DmNotifyPref) =>
    request<{ ok: true; level: string; sound: boolean }>(`/dms/${dmId}/notify`, {
      method: 'PUT',
      body: json(pref),
    }),
  dmInvites: () => request<{ invites: DmInvite[] }>('/dm-invites'),
  sendDmInvite: (dmId: string, userId: string) =>
    request<{ ok: true; inviteId: string }>(`/dms/${dmId}/invites`, {
      method: 'POST',
      body: json({ userId }),
    }),
  acceptDmInvite: (id: string) =>
    request<DmSummary>(`/dm-invites/${id}/accept`, { method: 'POST' }),
  declineDmInvite: (id: string) =>
    request<{ ok: true }>(`/dm-invites/${id}/decline`, { method: 'POST' }),
  dmInviteLink: (dmId: string) => request<{ link: DmInviteLink | null }>(`/dms/${dmId}/invite-link`),
  createDmInviteLink: (dmId: string) =>
    request<{ link: DmInviteLink }>(`/dms/${dmId}/invite-link`, { method: 'POST' }),
  revokeDmInviteLink: (dmId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/invite-link`, { method: 'DELETE' }),
  joinDmInviteLink: (code: string) =>
    request<DmSummary>(`/dm-invite-links/${encodeURIComponent(code)}/join`, { method: 'POST' }),
  missedCalls: (dmId: string) => request<{ missed: MissedCall[] }>(`/dms/${dmId}/missed`),
  reportMissedCall: (dmId: string, callerId: string) =>
    request<{ missed: MissedCall }>(`/dms/${dmId}/missed`, {
      method: 'POST',
      body: json({ callerId }),
    }),
  dismissMissedCall: (dmId: string, missedId: string) =>
    request<{ ok: true }>(`/dms/${dmId}/missed/${missedId}`, { method: 'DELETE' }),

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

  twoFactorSetup: (password: string) =>
    request<{ secret: string; otpauthUrl: string; recoveryCodes: string[] }>('/2fa/setup', {
      method: 'POST',
      body: json({ password }),
    }),
  twoFactorEnable: (code: string) =>
    request<{ ok: true }>('/2fa/enable', { method: 'POST', body: json({ code }) }),
  twoFactorDisable: (body: { password: string; code: string }) =>
    request<{ ok: true }>('/2fa/disable', { method: 'POST', body: json(body) }),

  createGuild: (body: { name: string; iconColor?: string }) =>
    request<{ guild: Guild }>('/guilds', { method: 'POST', body: json(body) }),
  updateGuild: (
    id: string,
    body: {
      name?: string;
      iconColor?: string;
      iconMediaId?: string | null;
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

  deleteAccount: (password: string, confirm: string) =>
    request<{ ok: true }>('/account', { method: 'DELETE', body: json({ password, confirm }) }),

  billing: () =>
    request<{
      configured: boolean;
      plan: 'free' | 'plus' | 'pro';
      planName: string;
      renewsAt: number | null;
      canManage: boolean;
      termsVersion: string;
      termsAccepted: boolean;
      termsAcceptedAt: number | null;
      plans: {
        id: 'free' | 'plus' | 'pro';
        name: string;
        priceCents: number;
        servers: number;
        blurb: string;
        features: string[];
      }[];
      donationAmounts: number[];
    }>('/billing'),
  checkout: (plan: 'plus' | 'pro', acceptTerms: boolean) =>
    request<{ url?: string; changed?: boolean; plan?: 'plus' | 'pro' }>('/billing/checkout', {
      method: 'POST',
      body: json({ plan, acceptTerms }),
    }),
  confirmBilling: (sessionId: string) =>
    request<{ ok: true; kind: string; plan?: string; amountCents?: number }>('/billing/confirm', {
      method: 'POST',
      body: json({ sessionId }),
    }),
  confirmDonation: (sessionId: string) =>
    request<{ ok: true; kind: string; amountCents?: number }>('/billing/donation/confirm', {
      method: 'POST',
      body: json({ sessionId }),
    }),
  billingPortal: () =>
    request<{ url: string }>('/billing/portal', { method: 'POST' }),
  donate: (amountCents: number) =>
    request<{ url: string }>('/billing/donate', {
      method: 'POST',
      body: json({ amountCents }),
    }),

  notificationPrefs: () =>
    request<{
      levels: { guildId: string; channelId: string | null; level: string }[];
    }>('/notification-prefs'),
  setNotificationPref: (body: { guildId: string; channelId?: string; level: string }) =>
    request<{ ok: true; guildId: string; channelId: string | null; level: string }>(
      '/notification-prefs',
      { method: 'PUT', body: json(body) },
    ),
  mentions: () =>
    request<{ unread: number; mentions: import('./types').MentionItem[] }>('/mentions'),
  markMentionsRead: (ids?: string[]) =>
    request<{ ok: true }>('/mentions/read', {
      method: 'POST',
      body: json(ids && ids.length ? { ids } : {}),
    }),
  replies: () =>
    request<{ unread: number; replies: import('./types').ReplyItem[] }>('/replies'),
  markRepliesRead: () =>
    request<{ ok: true }>('/replies/read', { method: 'POST', body: json({}) }),
  adminMetrics: (days = 14) =>
    request<{
      days: string[];
      rows: { day: string; name: string; count: number }[];
      totals: Record<string, number>;
      rates: {
        id: string;
        label: string;
        numerator: number;
        denominator: number;
        rate: number | null;
      }[];
    }>(`/admin/metrics?days=${days}`),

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

  createChannel: (guildId: string, body: { name: string; type: 'text' | 'voice' }) =>
    request<{ channel: Channel }>(`/guilds/${guildId}/channels`, {
      method: 'POST',
      body: json(body),
    }),
  updateChannel: (id: string, body: { name?: string; topic?: string; categoryId?: string | null }) =>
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

  messages: (channelId: string, before?: number, cancel?: AbortSignal) =>
    request<{ messages: Message[]; hasMore: boolean; canSend: boolean }>(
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
    request<{ canSend: boolean }>(`/channels/${channelId}/access`),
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
  /** True when the server wants a 6-digit code before it sets the cookie. */
  needsTwoFactor: (result: { user?: User; twoFactor?: boolean }) =>
    Boolean(result.twoFactor && !result.user),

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
