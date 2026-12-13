import { useEffect, useState } from 'react';
import { ArrowLeft, BadgeCheck, Check, CreditCard, Heart, Loader2, Sparkles } from 'lucide-react';
import { api } from '../lib/api';
import { store, toast, useApp } from '../lib/store';
import type { User } from '../lib/types';
import { Button, Logo } from './ui';

type Billing = Awaited<ReturnType<typeof api.billing>>;

const SHOWN_PLANS: Billing['plans'] = [
  {
    id: 'free',
    name: 'Cove Free',
    priceCents: 0,
    servers: 5,
    blurb: 'Everything you need to talk with friends.',
    features: ['5 servers', 'Voice rooms and screen share', '10 MB pictures and files', 'One year of message search'],
  },
  {
    id: 'plus',
    name: 'Cove Plus',
    priceCents: 500,
    servers: 10,
    blurb: 'More room for your groups and projects.',
    features: ['10 servers', '20 MB pictures and files', 'Three years of message search', 'A Plus badge on your profile'],
  },
  {
    id: 'pro',
    name: 'Cove Pro',
    priceCents: 1000,
    servers: 25,
    blurb: 'For busy communities and small teams.',
    features: [
      '25 servers',
      '30 MB pictures and files',
      'Search every message, with no time limit',
      'A Pro badge on your profile',
    ],
  },
];

const DONATION_AMOUNTS = [300, 500, 1000, 2500];

function price(cents: number) {
  return cents === 0 ? 'Free' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

export function PlanBadge({ plan }: { plan: User['plan'] }) {
  if (!plan || plan === 'free') return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-tide-500/30 bg-tide-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-tide-200">
      <BadgeCheck size={11} /> {plan}
    </span>
  );
}

/** Plan and billing controls. Used on the support page and in settings. */
export function PlanCard() {
  const user = useApp((state) => state.user);
  const userId = user?.id;
  const [billing, setBilling] = useState<Billing | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!userId) return;
    let alive = true;
    async function load() {
      const query = new URLSearchParams(window.location.search);
      const sessionId = query.get('session_id');
      if (query.get('billing') === 'success' && sessionId) {
        query.delete('billing');
        query.delete('session_id');
        window.history.replaceState({}, '', `${window.location.pathname}${query.size ? `?${query}` : ''}`);
        try {
          await api.confirmBilling(sessionId);
          toast('Your plan is active. Thank you.', 'success');
        } catch (problem) {
          toast(problem instanceof Error ? problem.message : 'Could not confirm the payment.', 'error');
        }
      }
      try {
        const data = await api.billing();
        if (alive) {
          setBilling(data);
          // Keep the global user in step, but do not create a new object when
          // the plan did not change: that would retrigger this effect forever.
          store.set((state) => {
            if (!state.user) return {};
            if (state.user.plan === data.plan && state.user.planRenewsAt === data.renewsAt) {
              return {};
            }
            return { user: { ...state.user, plan: data.plan, planRenewsAt: data.renewsAt } };
          });
        }
      } catch (problem) {
        if (alive) setError(problem instanceof Error ? problem.message : 'Could not read your plan.');
      }
    }
    void load();
    return () => {
      alive = false;
    };
  }, [userId]);

  async function openCheckout(plan: 'plus' | 'pro') {
    if (busy) return;
    setBusy(plan);
    try {
      const result = await api.checkout(plan);
      if (result.changed) {
        const data = await api.billing();
        setBilling(data);
        store.set((state) => {
          if (!state.user) return {};
          return { user: { ...state.user, plan: data.plan, planRenewsAt: data.renewsAt } };
        });
        toast(`You are now on ${data.planName}.`, 'success');
        setBusy('');
        return;
      }
      if (!result.url) throw new Error('Stripe did not return a checkout link.');
      window.location.assign(result.url);
    } catch (problem) {
      toast(problem instanceof Error ? problem.message : 'Could not start checkout.', 'error');
      setBusy('');
    }
  }

  async function openPortal() {
    if (busy) return;
    setBusy('portal');
    try {
      const { url } = await api.billingPortal();
      window.location.assign(url);
    } catch (problem) {
      toast(problem instanceof Error ? problem.message : 'Could not open billing.', 'error');
      setBusy('');
    }
  }

  const current = billing?.plan ?? user?.plan ?? 'free';
  const renews = billing?.renewsAt
    ? new Date(billing.renewsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    : null;

  return (
    <section className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
            <Sparkles size={15} className="text-tide-300" /> Your plan <PlanBadge plan={current} />
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            {current === 'free'
              ? 'Free: 5 servers. Upgrade for more servers and a profile badge.'
              : `${billing?.planName ?? current}. ${renews ? `Renews ${renews}.` : 'Manage it in the billing portal.'}`}
          </p>
        </div>
        {billing?.canManage ? (
          <Button type="button" variant="ghost" disabled={Boolean(busy)} onClick={() => void openPortal()}>
            {busy === 'portal' ? <Loader2 size={14} className="animate-spin" /> : <CreditCard size={14} />}
            Manage billing
          </Button>
        ) : null}
      </div>

      {error ? <p className="mt-2 text-xs text-rose-300">{error}</p> : null}
      {billing && !billing.configured ? (
        <p className="mt-2 rounded-lg border border-amber-400/30 bg-amber-400/5 px-2.5 py-2 text-xs text-amber-200">
          Payments are not switched on for this instance yet.
        </p>
      ) : null}

      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {(billing?.plans ?? SHOWN_PLANS).filter((plan) => plan.id !== 'free').map((plan) => {
          const active = current === plan.id;
          return (
            <div
              key={plan.id}
              className={`rounded-xl border p-3 ${
                active ? 'border-tide-500/40 bg-tide-500/10' : 'border-ink-700 bg-ink-850'
              }`}
            >
              <p className="flex items-center gap-1.5 text-sm font-semibold text-white">
                {plan.name} <PlanBadge plan={plan.id as User['plan']} />
              </p>
              <p className="mt-1 text-xs text-slate-400">
                {price(plan.priceCents)} / month · {plan.servers} servers
              </p>
              <Button
                type="button"
                className="mt-2 w-full"
                variant={active ? 'ghost' : 'primary'}
                disabled={Boolean(busy) || active || !user}
                onClick={() => void openCheckout(plan.id as 'plus' | 'pro')}
              >
                {active
                  ? 'Current plan'
                  : busy === plan.id
                    ? 'Updating…'
                    : current === 'free'
                      ? `Choose ${plan.name}`
                      : `Switch to ${plan.name}`}
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Small one-time gifts. This works before sign-in too. */
export function DonateButtons({ compact = false }: { compact?: boolean }) {
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState('');

  async function donate(cents: number) {
    if (busy) return;
    setBusy(cents);
    setError('');
    try {
      const { url } = await api.donate(cents);
      window.location.assign(url);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not start the donation.');
      setBusy(0);
    }
  }

  return (
    <div>
      <div className={compact ? 'flex flex-wrap gap-2' : 'grid grid-cols-2 gap-2 sm:grid-cols-4'}>
        {DONATION_AMOUNTS.map((cents) => (
          <Button
            key={cents}
            type="button"
            variant="ghost"
            disabled={Boolean(busy)}
            onClick={() => void donate(cents)}
            className="w-full"
          >
            {busy === cents ? <Loader2 size={14} className="animate-spin" /> : <Heart size={14} />}
            ${cents / 100}
          </Button>
        ))}
      </div>
      {error ? <p className="mt-2 text-xs text-rose-300">{error}</p> : null}
      <p className="mt-2 text-[11px] text-slate-500">One-time card payment. No account needed.</p>
    </div>
  );
}

/** The public plans and donation page at /support. */
export function SupportPage() {
  const user = useApp((state) => state.user);
  const query = new URLSearchParams(window.location.search);
  const donated = query.get('donation') === 'thanks';
  const cancelled = query.get('donation') === 'cancelled';
  const [notice, setNotice] = useState('');

  useEffect(() => {
    document.title = 'Support Cove — plans and donations';
    window.scrollTo(0, 0);
    if (donated) setNotice('Thank you. Your gift helps keep Cove online.');
    if (cancelled) setNotice('The donation was cancelled. Nothing was charged.');
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('session_id');
    if (donated && sessionId) {
      void api
        .confirmDonation(sessionId)
        .then(() => {
          params.delete('session_id');
          window.history.replaceState({}, '', `/support${params.size ? `?${params}` : ''}`);
        })
        .catch(() => undefined);
    }
  }, [donated, cancelled]);

  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-10 text-slate-200 sm:px-8">
      <div className="mx-auto w-full max-w-5xl">
        <div className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <Logo size={30} />
        </div>

        <header className="mx-auto mt-10 max-w-2xl text-center">
          <p className="text-[0.7rem] font-semibold uppercase tracking-[0.18em] text-tide-300">
            Support Cove
          </p>
          <h1 className="mt-3 font-display text-3xl font-semibold tracking-tight text-white sm:text-4xl">
            Keep a small place to talk online.
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-slate-400">
            Cove is free to use. A paid plan adds more servers and a badge. A one-time gift
            helps pay for the machines, the domain and the work behind it.
          </p>
        </header>

        {notice ? (
          <p
            role="status"
            className="mx-auto mt-6 max-w-xl rounded-xl border border-tide-500/40 bg-tide-500/10 px-4 py-3 text-center text-sm text-tide-100"
          >
            {notice}
          </p>
        ) : null}

        <section
          className="mt-6 grid gap-2 rounded-2xl border border-ink-700 bg-ink-850 p-3 text-sm sm:grid-cols-3"
          aria-label="Help"
        >
          <a className="rounded-xl px-3 py-2 text-slate-300 hover:bg-ink-800 hover:text-white" href="/faq">
            Questions and answers
          </a>
          <a className="rounded-xl px-3 py-2 text-slate-300 hover:bg-ink-800 hover:text-white" href="/contact">
            Contact the operator
          </a>
          <a className="rounded-xl px-3 py-2 text-slate-300 hover:bg-ink-800 hover:text-white" href="/status">
            Check the service status
          </a>
        </section>

        <section className="mt-4 grid gap-3 md:grid-cols-3" aria-label="Plans">
          {SHOWN_PLANS.map((plan) => {
            const active = user?.plan === plan.id || (plan.id === 'free' && (!user || user.plan === 'free'));
            return (
              <article
                key={plan.id}
                className={`flex flex-col rounded-2xl border p-5 ${
                  plan.id === 'plus'
                    ? 'border-tide-500/50 bg-tide-500/[0.07]'
                    : 'border-ink-700 bg-ink-850'
                }`}
              >
                {plan.id === 'plus' ? (
                  <span className="mb-2 w-fit rounded-full bg-tide-400 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-ink-900">
                    Most popular
                  </span>
                ) : null}
                <h2 className="font-display text-xl font-semibold text-white">{plan.name}</h2>
                <p className="mt-1 text-sm text-slate-400">{plan.blurb}</p>
                <p className="mt-4">
                  <span className="text-3xl font-semibold text-white">{price(plan.priceCents)}</span>
                  {plan.priceCents ? <span className="text-sm text-slate-500"> / month</span> : null}
                </p>
                <ul className="mt-4 flex-1 space-y-2">
                  {plan.features.map((feature) => (
                    <li key={feature} className="flex gap-2 text-sm text-slate-300">
                      <Check size={15} className="mt-0.5 shrink-0 text-tide-300" />
                      {feature}
                    </li>
                  ))}
                </ul>
                {plan.id === 'free' ? (
                  <a
                    href={user ? '/app' : '/app?mode=register'}
                    className="mt-5 inline-flex min-h-10 items-center justify-center rounded-xl border border-ink-600 px-4 text-sm font-semibold text-slate-200 transition hover:bg-ink-700"
                  >
                    {user ? 'Open Cove' : 'Start free'}
                  </a>
                ) : user ? (
                  <a
                    href="/settings/account"
                    className={`mt-5 inline-flex min-h-10 items-center justify-center rounded-xl px-4 text-sm font-semibold transition ${
                      active
                        ? 'border border-ink-600 text-slate-200 hover:bg-ink-700'
                        : 'bg-tide-400 text-ink-900 hover:bg-tide-300'
                    }`}
                  >
                    {active ? 'Current plan' : `Choose ${plan.name}`}
                  </a>
                ) : (
                  <a
                    href="/app?mode=register"
                    className="mt-5 inline-flex min-h-10 items-center justify-center rounded-xl border border-ink-600 px-4 text-sm font-semibold text-slate-200 transition hover:bg-ink-700"
                  >
                    Make an account to upgrade
                  </a>
                )}
              </article>
            );
          })}
        </section>

        {user ? (
          <section className="mt-6">
            <PlanCard />
          </section>
        ) : null}

        <section
          id="donate"
          className="mt-6 rounded-2xl border border-ink-700 bg-gradient-to-br from-ink-850 to-ink-900 p-5 sm:p-6"
        >
          <div className="grid gap-5 md:grid-cols-[1fr_auto] md:items-center">
            <div>
              <p className="flex items-center gap-2 font-display text-xl font-semibold text-white">
                <Heart size={18} className="text-rose-300" /> Give once, keep Cove small
              </p>
              <p className="mt-1 max-w-xl text-sm leading-relaxed text-slate-400">
                No subscription. Pick an amount. Stripe handles the card, and Cove never sees
                your card number.
              </p>
            </div>
            <div className="min-w-0 md:w-72">
              <DonateButtons />
            </div>
          </div>
        </section>

        <p className="mt-6 text-center text-xs text-slate-500">
          Payments are processed by Stripe. You can cancel a plan at any time in Account
          settings, and it stays active until the end of the paid period. Questions?{' '}
          <a className="underline hover:text-slate-300" href="/contact">
            Contact the operator
          </a>
          .
        </p>
      </div>
    </div>
  );
}
