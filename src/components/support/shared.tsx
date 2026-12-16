import type { ReactNode } from 'react';
import { ArrowLeft, BadgeCheck } from 'lucide-react';
import { api } from '../../lib/api';
import type { User } from '../../lib/types';
import { Logo } from '../ui';

export type Billing = Awaited<ReturnType<typeof api.billing>>;
export type Plan = Billing['plans'][number];

export const SHOWN_PLANS: Plan[] = [
  {
    id: 'free',
    name: 'Cove Free',
    priceCents: 0,
    servers: 5,
    blurb: 'Everything you need to talk with friends.',
    features: [
      '5 servers you own',
      'Voice rooms and screen share',
      '10 MB pictures and files',
      'One year of message search',
      'Unlimited direct messages',
    ],
  },
  {
    id: 'plus',
    name: 'Cove Plus',
    priceCents: 500,
    servers: 10,
    blurb: 'More room for your groups and projects.',
    features: [
      '10 servers you own',
      'Voice rooms and screen share',
      '20 MB pictures and files',
      'Three years of message search',
      'A Plus badge on your profile',
    ],
  },
  {
    id: 'pro',
    name: 'Cove Pro',
    priceCents: 1000,
    servers: 25,
    blurb: 'For busy communities and small teams.',
    features: [
      '25 servers you own',
      'Voice rooms and screen share',
      '30 MB pictures and files',
      'Search every message, with no time limit',
      'A Pro badge on your profile',
    ],
  },
];

export function price(cents: number) {
  return cents === 0 ? 'Free' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

export function planLabel(plan: User['plan']) {
  const found = SHOWN_PLANS.find((one) => one.id === plan);
  return found?.name ?? 'Cove Free';
}

function planFeatures(plan: Plan) {
  // The server is the one owner of what a plan includes. The local list is
  // only the fallback for a page that cannot reach the billing route.
  if (Array.isArray(plan.features) && plan.features.length) return plan.features;
  return SHOWN_PLANS.find((one) => one.id === plan.id)?.features ?? [];
}

export { planFeatures };

export function PlanBadge({ plan }: { plan: User['plan'] }) {
  if (!plan || plan === 'free') return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-tide-500/30 bg-tide-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-tide-200">
      <BadgeCheck size={11} /> {plan}
    </span>
  );
}

/**
 * The small public header used by the three separate pages. Donate, plans and
 * help each have one job, so a person always knows which page they are on.
 */
export function PublicShell({
  kicker,
  title,
  intro,
  children,
}: {
  kicker: string;
  title: string;
  intro: string;
  children: ReactNode;
}) {
  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-8 text-slate-200 sm:px-8 sm:py-10">
      <div className="mx-auto w-full max-w-5xl">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <nav className="flex items-center gap-1 text-sm" aria-label="Cove pages">
            <a
              href="/plans"
              className="rounded-lg px-2.5 py-1.5 text-slate-400 transition hover:bg-ink-800 hover:text-white"
            >
              Plans
            </a>
            <a
              href="/donate"
              className="rounded-lg px-2.5 py-1.5 text-slate-400 transition hover:bg-ink-800 hover:text-white"
            >
              Donate
            </a>
            <a
              href="/support"
              className="rounded-lg px-2.5 py-1.5 text-slate-400 transition hover:bg-ink-800 hover:text-white"
            >
              Support
            </a>
            <span className="ml-1.5">
              <Logo size={28} />
            </span>
          </nav>
        </div>

        <header className="mx-auto mt-10 max-w-2xl text-center">
          <p className="text-[0.7rem] font-semibold uppercase tracking-[0.18em] text-tide-300">
            {kicker}
          </p>
          <h1 className="mt-3 font-display text-3xl font-semibold tracking-tight text-white sm:text-4xl">
            {title}
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-slate-400">{intro}</p>
        </header>

        {children}

        <p className="mt-8 text-center text-xs text-slate-500">
          Cove is open source. Payments use Stripe, and Cove never sees your card number.
        </p>
      </div>
    </div>
  );
}
