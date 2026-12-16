import { useEffect, useState } from 'react';
import { Check, CreditCard, Loader2, Sparkles } from 'lucide-react';
import { api } from '../../lib/api';
import { paymentUrl } from '../../lib/paymentUrl';
import { store, toast, useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { Button } from '../ui';
import {
  PlanBadge,
  SHOWN_PLANS,
  planFeatures,
  planLabel,
  price,
  type Billing,
} from './shared';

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
          })}
          .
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
