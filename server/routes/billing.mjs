import { one, run } from '../db.mjs';
import {
  PLANS,
  PLAN_TERMS_VERSION,
  billingSummary,
  changePlan,
  confirmCheckout,
  createCheckout,
  createPortal,
} from '../billing.mjs';

/**
 * Session users use camelCase Stripe ids; billing helpers also accept the
 * snake_case names from database rows. Keep both shapes working here without
 * exposing the Stripe ids on the public user object.
 */
export function billingUser(user) {
  return {
    ...user,
    stripe_customer_id: user.stripe_customer_id ?? user.stripeCustomerId ?? null,
    stripe_subscription_id: user.stripe_subscription_id ?? user.stripeSubscriptionId ?? null,
  };
}

/**
 * Saves the plan terms a person accepted and when. A newer terms version asks
 * for a new tick, so the saved date then moves with it.
 */
async function rememberPlanTerms(userId) {
  try {
    await run(
      `UPDATE users
          SET plan_terms_accepted_at = $1,
              plan_terms_version = $2
        WHERE id = $3`,
      [Date.now(), PLAN_TERMS_VERSION, userId],
    );
  } catch (error) {
    // The payment is still valid; a missing record must not fail the request.
    console.error('[billing] plan terms record', error?.message ?? error);
  }
}

/** Plans, Checkout, donations and the customer portal. */
export function addBillingRoutes(router, deps) {
  const { requireAuth, fail, rateLimit } = deps;

  router.get('/billing', requireAuth, async (req, res) => {
    res.json(await billingSummary(billingUser(req.user)));
  });

  router.post('/billing/checkout', requireAuth, async (req, res) => {
    const plan = String(req.body?.plan ?? '');
    if (!PLANS[plan] || plan === 'free') return fail(res, 400, 'Pick Plus or Pro.');
    if (!rateLimit(`checkout:${req.user.id}`, 6, 60_000)) {
      return fail(res, 429, 'Too many checkout attempts. Wait a minute.');
    }
    if (req.body?.acceptTerms !== true) {
      return fail(res, 400, 'Read and accept the plan terms first.');
    }
    const account = billingUser(req.user);
    try {
      // Replace the price on the existing subscription. Never start a second
      // Checkout for someone who already pays: that would bill them twice.
      if (account.stripe_subscription_id) {
        if (account.plan === plan) {
          return fail(res, 409, `You are already on ${PLANS[plan].name}.`);
        }
        const changed = await changePlan({ user: account, plan });
        await rememberPlanTerms(req.user.id);
        return res.json({ changed: true, plan: changed.plan });
      }
      if (account.plan !== 'free') {
        return fail(res, 409, 'Your paid plan has no active subscription. Use Manage billing or contact support.');
      }
      const session = await createCheckout({ user: account, plan });
      await rememberPlanTerms(req.user.id);
      res.json({ url: session.url });
    } catch (error) {
      return fail(res, error?.status ?? 502, error?.message ?? 'Could not start checkout.');
    }
  });

  // The success page calls this so the plan changes at once, even before the
  // webhook is delivered.
  router.post('/billing/confirm', requireAuth, async (req, res) => {
    if (!rateLimit(`confirm:${req.user.id}`, 10, 60_000)) {
      return fail(res, 429, 'Too many requests. Wait a minute.');
    }
    try {
      const result = await confirmCheckout({ user: req.user, sessionId: req.body?.sessionId });
      res.json({ ok: true, ...result });
    } catch (error) {
      return fail(res, error?.status ?? 502, error?.message ?? 'Could not confirm the payment.');
    }
  });

  // A donation can come back to a person with no account. Stripe still proves
  // that the session exists and was paid.
  router.post('/billing/donation/confirm', async (req, res) => {
    const key = `donation-confirm:${req.clientIp || req.socket.remoteAddress || 'unknown'}`;
    if (!rateLimit(key, 10, 60_000)) return fail(res, 429, 'Too many requests.');
    try {
      const result = await confirmCheckout({ user: null, sessionId: req.body?.sessionId });
      res.json({ ok: true, ...result });
    } catch (error) {
      return fail(res, error?.status ?? 502, error?.message ?? 'Could not confirm the donation.');
    }
  });

  router.post('/billing/portal', requireAuth, async (req, res) => {
    if (!rateLimit(`portal:${req.user.id}`, 6, 60_000)) {
      return fail(res, 429, 'Too many requests. Wait a minute.');
    }
    try {
      const url = await createPortal(billingUser(req.user).stripe_customer_id);
      res.json({ url });
    } catch (error) {
      return fail(res, error?.status ?? 502, error?.message ?? 'Could not open billing.');
    }
  });

  // A donation does not need an account. Keep it cheap and rate-limited so a
  // script cannot create thousands of Checkout sessions.
  router.post('/billing/donate', async (req, res) => {
    const key = `donate:${req.clientIp || req.socket.remoteAddress || 'unknown'}`;
    if (!rateLimit(key, 8, 60_000)) {
      return fail(res, 429, 'Too many attempts. Wait a minute.');
    }
    const cents = Number(req.body?.amountCents);
    try {
      // An optional signed-in session gives the gift a name; it is not needed.
      const account = req.user
        ? await one('SELECT id, email, stripe_customer_id FROM users WHERE id = $1', [req.user.id])
        : null;
      const session = await createCheckout({ user: account, plan: 'donation', donationCents: cents });
      res.json({ url: session.url });
    } catch (error) {
      return fail(res, error?.status ?? 502, error?.message ?? 'Could not start the donation.');
    }
  });
}
