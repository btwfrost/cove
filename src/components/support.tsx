import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Check,
  CreditCard,
  Heart,
  HelpCircle,
  KeyRound,
  Loader2,
  MessageCircleQuestion,
  Mic,
  Server,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { api } from '../lib/api';
import { paymentUrl } from '../lib/paymentUrl';
import { store, toast, useApp } from '../lib/store';
import type { User } from '../lib/types';
import { Button, Logo } from './ui';

type Billing = Awaited<ReturnType<typeof api.billing>>;
type Plan = Billing['plans'][number];

const SHOWN_PLANS: Plan[] = [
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

const DONATION_AMOUNTS = [300, 500, 1000, 2500];

function price(cents: number) {
  return cents === 0 ? 'Free' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

function planLabel(plan: User['plan']) {
  const found = SHOWN_PLANS.find((one) => one.id === plan);
  return found?.name ?? 'Cove Free';
}

export function PlanBadge({ plan }: { plan: User['plan'] }) {
  if (!plan || plan === 'free') return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-tide-500/30 bg-tide-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-tide-200">
      <BadgeCheck size={11} /> {plan}
    </span>
  );
}

/* ---------------------------------------------------------------- shared */

/**
 * The small public header used by the three separate pages. Donate, plans and
 * help each have one job, so a person always knows which page they are on.
 */
function PublicShell({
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

/* ------------------------------------------------------------ plan card */

function planFeatures(plan: Plan) {
  // The server is the one owner of what a plan includes. The local list is
  // only the fallback for a page that cannot reach the billing route.
  if (Array.isArray(plan.features) && plan.features.length) return plan.features;
  return SHOWN_PLANS.find((one) => one.id === plan.id)?.features ?? [];
}

/**
 * The full plan list with actions. It sits at the top of Account settings, so
 * changing a plan happens in one place and every limit is visible before the
 * person pays.
 */
export function PlanCard() {
  const user = useApp((state) => state.user);
  const userId = user?.id;
  const [billing, setBilling] = useState<Billing | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  // A paid checkout needs a real tick on the plan terms. The server checks it
  // too, so a direct call cannot skip the record.
  const [agree, setAgree] = useState(false);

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
          if (data.termsAccepted) setAgree(true);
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
    if (!agree) {
      toast('Read and accept the plan terms first.', 'error');
      return;
    }
    setBusy(plan);
    try {
      const result = await api.checkout(plan, true);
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
      window.location.assign(paymentUrl(result.url));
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
      window.location.assign(paymentUrl(url));
    } catch (problem) {
      toast(problem instanceof Error ? problem.message : 'Could not open billing.', 'error');
      setBusy('');
    }
  }

  const plans = (billing?.plans?.length ? billing.plans : SHOWN_PLANS)
    .slice()
    .sort((a, b) => a.priceCents - b.priceCents);
  const current = billing?.plan ?? user?.plan ?? 'free';
  const renews = billing?.renewsAt
    ? new Date(billing.renewsAt).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : null;

  return (
    <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
            <Sparkles size={15} className="text-tide-300" /> Your plan <PlanBadge plan={current} />
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            {current === 'free'
              ? 'Cove Free is yours with no time limit. A paid plan adds more servers, larger files and longer search.'
              : `${billing?.planName ?? planLabel(current)}. ${renews ? `Renews ${renews}.` : 'Manage it in the billing portal.'}`}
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

      <div className="mt-3 grid gap-2 md:grid-cols-3">
        {plans.map((plan) => {
          const active = current === plan.id;
          const paid = plan.priceCents > 0;
          const features = planFeatures(plan);
          return (
            <div
              key={plan.id}
              className={`flex flex-col rounded-lg border p-3 ${
                active ? 'border-tide-500/40 bg-tide-500/10' : 'border-ink-700 bg-ink-850'
              }`}
            >
              <p className="flex items-center gap-1.5 text-sm font-semibold text-white">
                {plan.name} <PlanBadge plan={plan.id as User['plan']} />
              </p>
              <p className="mt-1 text-xs text-slate-400">
                {price(plan.priceCents)}
                {paid ? ' / month' : ' forever'} · {plan.servers} servers
              </p>
              <ul className="mt-2 flex-1 space-y-1.5">
                {features.map((feature) => (
                  <li key={feature} className="flex gap-1.5 text-[11px] leading-relaxed text-slate-300">
                    <Check size={12} className="mt-0.5 shrink-0 text-tide-300" />
                    {feature}
                  </li>
                ))}
              </ul>
              <Button
                type="button"
                className="mt-3 w-full"
                variant={active ? 'ghost' : 'primary'}
                disabled={Boolean(busy) || active || !user || (paid && !agree)}
                title={paid && !agree ? 'Tick the plan terms first' : undefined}
                onClick={() => {
                  if (paid) void openCheckout(plan.id as 'plus' | 'pro');
                  else void openPortal();
                }}
              >
                {active
                  ? 'Current plan'
                  : busy === plan.id
                    ? 'Updating…'
                    : paid
                      ? current === 'free'
                        ? `Choose ${plan.name}`
                        : `Switch to ${plan.name}`
                      : 'Go to billing'}
              </Button>
            </div>
          );
        })}
      </div>

      <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-xs leading-relaxed text-slate-300">
        <input
          type="checkbox"
          checked={agree}
          onChange={(event) => setAgree(event.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 accent-tide-400"
        />
        <span>
          I have read the{' '}
          <a
            href="/terms"
            target="_blank"
            rel="noreferrer"
            className="text-tide-200 underline decoration-tide-500/50 underline-offset-2 hover:text-tide-100"
          >
            terms of service
          </a>
          . I understand a paid plan renews every month until I cancel, and payments are not
          refunded for unused time, except where the law requires.
        </span>
      </label>
      {billing?.termsAccepted && billing.termsAcceptedAt ? (
        <p className="mt-1.5 text-[11px] text-slate-500">
          Plan terms accepted on{' '}
          {new Date(billing.termsAcceptedAt).toLocaleDateString(undefined, {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          })}.
        </p>
      ) : null}

      <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
        Limits apply to each account. A plan renews each month and can be cancelled at any time. It
        stays active until the end of the paid period. Payments are not refunded for an unused part,
        except where the law requires a refund.
      </p>
    </section>
  );
}

/* -------------------------------------------------------------- donations */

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
      window.location.assign(paymentUrl(url));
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
      <p className="mt-2 text-[11px] text-slate-500">
        One-time card payment. No account needed, and no subscription.
      </p>
    </div>
  );
}

/** The one-time gift page at /donate. It has no plans and no support form. */
export function DonatePage() {
  const query = new URLSearchParams(window.location.search);
  const donated = query.get('donation') === 'thanks';
  const cancelled = query.get('donation') === 'cancelled';
  const [notice, setNotice] = useState('');

  useEffect(() => {
    document.title = 'Donate to Cove';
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
          window.history.replaceState({}, '', `/donate${params.size ? `?${params}` : ''}`);
        })
        .catch(() => undefined);
    }
  }, [donated, cancelled]);

  return (
    <PublicShell
      kicker="Donate"
      title="Give once. Keep Cove small."
      intro="Cove is free to use. A one-time gift helps pay for the machines, the domain and the work behind it. There is no subscription."
    >
      {notice ? (
        <p
          role="status"
          className="mx-auto mt-6 max-w-xl rounded-lg border border-tide-500/40 bg-tide-500/10 px-4 py-3 text-center text-sm text-tide-100"
        >
          {notice}
        </p>
      ) : null}

      <section className="mx-auto mt-6 max-w-2xl rounded-lg border border-ink-700 bg-ink-850 p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <Heart size={18} className="text-rose-300" />
          <h2 className="font-display text-xl font-semibold text-white">Pick an amount</h2>
        </div>
        <p className="mt-1 max-w-xl text-sm leading-relaxed text-slate-400">
          Stripe handles the card. Cove never sees your card number, and nothing is charged again
          later.
        </p>
        <div className="mt-4">
          <DonateButtons />
        </div>
      </section>

      <section className="mx-auto mt-4 grid max-w-2xl gap-2 text-sm sm:grid-cols-2">
        <a
          href="/faq"
          className="rounded-lg border border-ink-700 bg-ink-850 px-4 py-3 text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          Questions about Cove
        </a>
        <a
          href="/contact"
          className="rounded-lg border border-ink-700 bg-ink-850 px-4 py-3 text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          Ask the operator
        </a>
        <a
          href="/plans"
          className="rounded-lg border border-ink-700 bg-ink-850 px-4 py-3 text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          See paid plans
        </a>
        <a
          href="/support"
          className="rounded-lg border border-ink-700 bg-ink-850 px-4 py-3 text-slate-300 transition hover:border-ink-500 hover:text-white"
        >
          Get help
        </a>
      </section>
    </PublicShell>
  );
}

/* ----------------------------------------------------------------- plans */

function PublicPlanCard({ plan }: { plan: Plan }) {
  const user = useApp((state) => state.user);
  const active = user?.plan === plan.id || (plan.id === 'free' && (!user || user.plan === 'free'));
  const paid = plan.priceCents > 0;
  const features = planFeatures(plan);

  return (
    <article
      className={`flex flex-col rounded-lg border p-5 ${
        plan.id === 'plus'
          ? 'border-tide-500/50 bg-tide-500/[0.07]'
          : 'border-ink-700 bg-ink-850'
      }`}
    >
      {plan.id === 'plus' ? (
        <span className="mb-2 w-fit rounded-[4px] bg-tide-400 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
          Most popular
        </span>
      ) : null}
      <h2 className="font-display text-xl font-semibold text-white">{plan.name}</h2>
      <p className="mt-1 text-sm text-slate-400">{plan.blurb}</p>
      <p className="mt-4">
        <span className="text-3xl font-semibold text-white">{price(plan.priceCents)}</span>
        {paid ? <span className="text-sm text-slate-500"> / month</span> : null}
      </p>
      <ul className="mt-4 flex-1 space-y-2">
        {features.map((feature) => (
          <li key={feature} className="flex gap-2 text-sm text-slate-300">
            <Check size={15} className="mt-0.5 shrink-0 text-tide-300" />
            {feature}
          </li>
        ))}
      </ul>
      {plan.id === 'free' ? (
        <a
          href={user ? '/app' : '/app?mode=register'}
          className="mt-5 inline-flex min-h-10 items-center justify-center rounded-[4px] border border-ink-600 px-4 text-sm font-semibold text-slate-200 transition hover:bg-ink-700"
        >
          {user ? 'Open Cove' : 'Start free'}
        </a>
      ) : user ? (
        <a
          href="/settings/account"
          className={`mt-5 inline-flex min-h-10 items-center justify-center rounded-[4px] px-4 text-sm font-semibold transition ${
            active
              ? 'border border-ink-600 text-slate-200 hover:bg-ink-700'
              : 'bg-tide-400 text-white hover:bg-tide-500'
          }`}
        >
          {active ? 'Current plan' : `Choose ${plan.name}`}
        </a>
      ) : (
        <a
          href="/app?mode=register"
          className="mt-5 inline-flex min-h-10 items-center justify-center rounded-[4px] border border-ink-600 px-4 text-sm font-semibold text-slate-200 transition hover:bg-ink-700"
        >
          Make an account to upgrade
        </a>
      )}
    </article>
  );
}

/** The public plan list at /plans. Changing a plan happens in Account settings. */
export function PlansPage() {
  const user = useApp((state) => state.user);

  useEffect(() => {
    document.title = 'Cove plans';
    window.scrollTo(0, 0);
  }, []);

  return (
    <PublicShell
      kicker="Plans"
      title="More room, when your group grows."
      intro="Every plan includes chat, voice and screen share. Paid plans add servers, larger uploads, longer search and a profile badge."
    >
      <section className="mt-6 grid gap-3 md:grid-cols-3" aria-label="Plans">
        {SHOWN_PLANS.map((plan) => (
          <PublicPlanCard key={plan.id} plan={plan} />
        ))}
      </section>

      <section className="mt-4 flex flex-col gap-2 rounded-lg border border-ink-700 bg-ink-850 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm font-medium text-white">
            {user ? `You are on ${planLabel(user.plan)}.` : 'Plans belong to an account.'}
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            {user
              ? 'See every limit and change your plan in Account settings.'
              : 'Make a free account first. You can upgrade or cancel at any time.'}
          </p>
        </div>
        <a
          href={user ? '/settings/account' : '/app?mode=register'}
          className="inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-[3px] bg-tide-400 px-4 text-sm font-semibold text-white transition hover:bg-tide-500"
        >
          {user ? 'Manage your plan' : 'Create a free account'} <ArrowRight size={15} />
        </a>
      </section>

      <p className="mt-4 text-center text-xs text-slate-500">
        Questions about a plan?{' '}
        <a href="/support" className="underline hover:text-slate-300">
          Visit Support
        </a>
        .
      </p>
    </PublicShell>
  );
}

/* --------------------------------------------------------------- support */

const HELP_LINKS = [
  {
    href: '/faq',
    title: 'Questions and answers',
    body: 'Accounts, voice, privacy, uploads and the Windows app.',
    icon: MessageCircleQuestion,
  },
  {
    href: '/plans',
    title: 'Plans and limits',
    body: 'What each plan adds, and where to change it.',
    icon: Sparkles,
  },
  {
    href: '/import',
    title: 'Move from Discord',
    body: 'Read the six import steps and what comes over.',
    icon: Server,
  },
  {
    href: '/download',
    title: 'Windows app',
    body: 'Download Cove or let the app update itself.',
    icon: Wrench,
  },
  {
    href: '/faq',
    title: 'Voice and screen share',
    body: 'Microphone, speakers, and screen sharing help.',
    icon: Mic,
  },
  {
    href: '/contact',
    title: 'Contact the operator',
    body: 'Report a problem or ask a private question.',
    icon: KeyRound,
  },
];

/** The help page at /support. The ? buttons in the app always land here. */
export function SupportPage() {
  useEffect(() => {
    document.title = 'Support — Cove';
    window.scrollTo(0, 0);
    // Old donation return links went to /support. Send them to their own page.
    const params = new URLSearchParams(window.location.search);
    if (params.has('donation') || window.location.hash === '#donate') {
      window.location.replace(`/donate${params.size ? `?${params}` : ''}`);
    }
  }, []);

  return (
    <PublicShell
      kicker="Support"
      title="How can we help?"
      intro="Pick a topic. If the answer is not here, send a private message to the operator."
    >
      <section className="mt-6 grid gap-2 sm:grid-cols-2 lg:grid-cols-3" aria-label="Help topics">
        {HELP_LINKS.map((entry) => {
          const Icon = entry.icon;
          return (
            <a
              key={`${entry.href}:${entry.title}`}
              href={entry.href}
              className="group rounded-lg border border-ink-700 bg-ink-850 p-4 transition hover:border-tide-500/40 hover:bg-ink-800"
            >
              <p className="flex items-center gap-2 text-sm font-semibold text-white">
                <Icon size={16} className="text-tide-300" />
                {entry.title}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-slate-400">{entry.body}</p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] text-slate-500 transition group-hover:text-tide-200">
                Open <ArrowRight size={12} />
              </span>
            </a>
          );
        })}
      </section>

      <section className="mt-4 grid gap-2 rounded-lg border border-ink-700 bg-ink-850 p-4 sm:grid-cols-2">
        <a
          href="/contact"
          className="flex items-center justify-center gap-2 rounded-[3px] bg-tide-400 px-4 py-3 text-sm font-semibold text-white transition hover:bg-tide-500"
        >
          <HelpCircle size={16} /> Send a private message
        </a>
        <a
          href="/status"
          className="flex items-center justify-center gap-2 rounded-[4px] border border-ink-600 px-4 py-3 text-sm font-semibold text-slate-200 transition hover:bg-ink-700"
        >
          Check the service status <ArrowRight size={15} />
        </a>
      </section>

      <p className="mt-5 text-center text-xs text-slate-500">
        Want to help pay for the machines?{' '}
        <a href="/donate" className="underline hover:text-slate-300">
          Make a one-time gift
        </a>
        .
      </p>
    </PublicShell>
  );
}
