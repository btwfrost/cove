import type { MentionItem, ReplyItem, ReportContext } from '../types';
import { json, request } from './core';

export const operatorApi = {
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
        messageId: string | null;
        dmMessageId: string | null;
        messageExists: boolean;
        dmMessageExists: boolean;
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
  operatorUsers: (query = '') =>
    request<{
      users: {
        id: string;
        username: string;
        displayName: string;
        plan: string;
        createdAt: number;
        guilds: number;
        owned: number;
        messages: number;
        suspended: boolean;
        suspensionExpired: boolean;
        suspendedAt: number | null;
        suspendedUntil: number | null;
        suspensionReason: string | null;
      }[];
    }>(`/admin/users?q=${encodeURIComponent(query)}`),
  suspendUser: (userId: string, body: { reason: string; durationHours: number | null }) =>
    request<{
      ok: true;
      suspended: true;
      suspendedUntil: number | null;
      suspensionReason: string;
    }>(`/admin/users/${userId}/suspend`, { method: 'POST', body: json(body) }),
  unsuspendUser: (userId: string) =>
    request<{ ok: true; suspended: false }>(`/admin/users/${userId}/unsuspend`, {
      method: 'POST',
    }),
  deleteOperatorMessage: (kind: 'channel' | 'dm', messageId: string, reason?: string) =>
    request<{ ok: true; messageId: string }>(
      `/admin/${kind === 'dm' ? 'dm-messages' : 'messages'}/${messageId}/delete`,
      { method: 'POST', body: json(reason ? { reason } : {}) },
    ),
  operatorServers: (query = '') =>
    request<{
      servers: {
        id: string;
        name: string;
        createdAt: number;
        memberCount: number;
        listed: boolean;
        blocked: boolean;
        removable: boolean;
        owner: { id: string; username: string; displayName: string };
      }[];
    }>(`/admin/servers?q=${encodeURIComponent(query)}`),
  deleteOperatorServer: (guildId: string, reason: string) =>
    request<{ ok: true; guildId: string }>(`/admin/servers/${guildId}/delete`, {
      method: 'POST',
      body: json({ reason }),
    }),
  operatorAudit: () =>
    request<{
      entries: {
        id: string;
        actorName: string;
        action: string;
        targetType: string;
        targetId: string | null;
        targetName: string | null;
        reason: string | null;
        detail: string | null;
        createdAt: number;
      }[];
    }>('/admin/audit'),

  myReports: () =>
    request<{ reports: { id: string; reason: string; createdAt: number; status: string }[] }>(
      '/reports/mine',
    ),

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
      /** Counts only: never peer addresses or machine ids. */
      peerNetwork: {
        enabled: boolean;
        configured: number;
        answered: number;
        failed: number;
      };
      voice: {
        localSeats: number;
        evictions: number;
        peerErrors: number;
        duplicateEvents: number;
        drift: {
          state: 'off' | 'unknown' | 'clear' | 'drift';
          staleSeats: number | null;
          checkedAt: number | null;
        };
      };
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

  notificationPrefs: () =>
    request<{
      levels: {
        guildId: string;
        channelId: string | null;
        level: string;
        expiresAt: number | null;
      }[];
    }>('/notification-prefs'),
  setNotificationPref: (body: {
    guildId: string;
    channelId?: string;
    level: string;
    durationMinutes?: number;
  }) =>
    request<{
      ok: true;
      guildId: string;
      channelId: string | null;
      level: string;
      expiresAt: number | null;
    }>('/notification-prefs', { method: 'PUT', body: json(body) }),
  resetNotificationPref: (body: { guildId: string; channelId?: string }) => {
    const query = new URLSearchParams({ guildId: body.guildId });
    if (body.channelId) query.set('channelId', body.channelId);
    return request<{ ok: true }>(`/notification-prefs?${query.toString()}`, {
      method: 'DELETE',
    });
  },
  mentions: () => request<{ unread: number; mentions: MentionItem[] }>('/mentions'),
  markMentionsRead: (ids?: string[]) =>
    request<{ ok: true }>('/mentions/read', {
      method: 'POST',
      body: json(ids && ids.length ? { ids } : {}),
    }),
  replies: () => request<{ unread: number; replies: ReplyItem[] }>('/replies'),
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
};
