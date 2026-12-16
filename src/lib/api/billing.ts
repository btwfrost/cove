import { json, request } from './core';

export const billingApi = {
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
};
