import type { User } from '../types';
import { json, request } from './core';

export const authApi = {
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

  twoFactorSetup: (password: string) =>
    request<{ secret: string; otpauthUrl: string; recoveryCodes: string[] }>('/2fa/setup', {
      method: 'POST',
      body: json({ password }),
    }),
  twoFactorEnable: (code: string) =>
    request<{ ok: true }>('/2fa/enable', { method: 'POST', body: json({ code }) }),
  twoFactorDisable: (body: { password: string; code: string }) =>
    request<{ ok: true }>('/2fa/disable', { method: 'POST', body: json(body) }),

  /** True when the server wants a 6-digit code before it sets the cookie. */
  needsTwoFactor: (result: { user?: User; twoFactor?: boolean }) =>
    Boolean(result.twoFactor && !result.user),
};
