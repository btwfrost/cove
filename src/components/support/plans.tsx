import { useEffect } from 'react';
import { ArrowRight, Check } from 'lucide-react';
import { useApp } from '../../lib/store';
import { PublicShell, SHOWN_PLANS, planFeatures, planLabel, price, type Plan } from './shared';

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
