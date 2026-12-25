import crypto from 'node:crypto';
import { one, run, tx } from './db.mjs';
import { DONATION_AMOUNTS, SHOWN_PLANS } from '../shared/publicContent.js';

/**
 * Small Stripe client for Cove.
 *
 * Stripe keys stay on the server. The browser only gets a Checkout or customer
 * portal URL. There is no Stripe package here: the API is a form POST, so the
 * app stays small and the calls are easy to test with a fake server.
 */

const PLAN_LIMITS = {
  free: { uploadBytes: 10 * 1024 * 1024, searchDays: 365 },
  plus: { uploadBytes: 20 * 1024 * 1024, searchDays: 1095 },
  pro: { uploadBytes: 30 * 1024 * 1024, searchDays: 0 },
};

export const PLANS = Object.fromEntries(
  SHOWN_PLANS.map((plan) => [plan.id, { ...plan, ...PLAN_LIMITS[plan.id] }]),
);

export { DONATION_AMOUNTS };

/** The biggest chat upload this plan allows, in bytes. */
export function planUploadBytes(plan) {
  return PLANS[String(plan ?? 'free')]?.uploadBytes ?? PLANS.free.uploadBytes;
}

/** How far back message search reads. Zero means no time limit. */
export function planSearchDays(plan) {
  return PLANS[String(plan ?? 'free')]?.searchDays ?? PLANS.free.searchDays;
}

/** The date at the top of the plan terms. A checkout saves this version. */
export const PLAN_TERMS_VERSION = '2026-12-14';

const MAX_DONATION = 50000;

export function planMaxGuilds(plan) {
  return PLANS[String(plan ?? 'free')]?.servers ?? PLANS.free.servers;
}

export function billingConfigured() {
  return Boolean(String(process.env.STRIPE_API || process.env.STRIPE_SECRET_KEY || '').trim());
}

function secretKey() {
  return String(process.env.STRIPE_API || process.env.STRIPE_SECRET_KEY || '').trim();
}

function baseUrl() {
  return String(process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, '');
}

export function siteOrigin() {
  return String(process.env.SITE_ORIGIN || 'https://covevoice.com').replace(/\/$/, '');
}

function add(form, key, value) {
  if (value === undefined || value === null || value === '') return;
  form.append(key, String(value));
}

async function stripeGet(path) {
  const key = secretKey();
  if (!key) {
    const error = new Error('Billing is not set up yet.');
    error.status = 503;
    throw error;
  }
  const response = await fetch(`${baseUrl()}${path}`, {
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'user-agent': 'Cove/1 billing',
    },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error?.message || 'Stripe did not accept that request.');
    error.status = 502;
    throw error;
  }
  return data;
}

async function stripePost(path, params) {
  const key = secretKey();
  if (!key) {
    const error = new Error('Billing is not set up yet.');
    error.status = 503;
    throw error;
  }
  const response = await fetch(`${baseUrl()}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Cove/1 billing',
    },
    body: params.toString(),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error?.message || 'Stripe did not accept that request.');
    error.status = 502;
    throw error;
  }
  return data;
}

/**
 * Stop a paid plan at once, before the account row is removed. Without this,
 * Stripe would keep charging a person who has deleted their account.
 */
export async function cancelSubscriptionNow(subscriptionId) {
  if (!subscriptionId) return;
  const key = secretKey();
  if (!key) {
    const error = new Error('Billing is not set up yet.');
    error.status = 503;
    throw error;
  }
  const response = await fetch(`${baseUrl()}/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'user-agent': 'Cove/1 billing',
    },
  });
  // A subscription that Stripe already dropped is safe to treat as cancelled.
  if (response.status === 404) return;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error?.message || 'Stripe did not cancel the subscription.');
    error.status = 502;
    throw error;
  }
}

function checkoutUrls(origin, plan) {
  if (plan === 'donation') {
    return {
      success: `${origin}/donate?donation=thanks&session_id={CHECKOUT_SESSION_ID}`,
      cancel: `${origin}/donate?donation=cancelled`,
    };
  }
  return {
    success: `${origin}/settings/account?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel: `${origin}/settings/account?billing=cancelled`,
  };
}

/** Starts a Stripe Checkout session and returns its hosted URL. */
export async function createCheckout({ user, plan, donationCents }) {
  const origin = siteOrigin();
  const isDonation = plan === 'donation';
  if (!isDonation && !PLANS[plan]) {
    const error = new Error('That plan is not available.');
    error.status = 400;
    throw error;
  }
  const amount = isDonation ? Number(donationCents) : PLANS[plan].priceCents;
  if (!Number.isInteger(amount) || amount < 100 || amount > MAX_DONATION) {
    const error = new Error('Choose a donation from $1 to $500.');
    error.status = 400;
    throw error;
  }

  const form = new URLSearchParams();
  add(form, 'mode', isDonation ? 'payment' : 'subscription');
  add(form, 'success_url', checkoutUrls(origin, isDonation ? 'donation' : plan).success);
  add(form, 'cancel_url', checkoutUrls(origin, isDonation ? 'donation' : plan).cancel);
  // Stripe's 2026-09-30 API replaced payment_method_types with this field.
  add(form, 'allowed_payment_method_types[0]', 'card');
  add(form, 'allow_promotion_codes', 'true');
  add(form, 'line_items[0][quantity]', '1');
  add(form, 'line_items[0][price_data][currency]', 'usd');
  add(form, 'line_items[0][price_data][unit_amount]', amount);
  add(
    form,
    'line_items[0][price_data][product_data][name]',
    isDonation ? 'Donation to Cove' : PLANS[plan].name,
  );
  add(
    form,
    'line_items[0][price_data][product_data][description]',
    isDonation
      ? 'A one-time gift to help pay for Cove.'
      : `${PLANS[plan].servers} servers, billed every month.`,
  );
  if (!isDonation) add(form, 'line_items[0][price_data][recurring][interval]', 'month');

  add(form, 'metadata[cove_kind]', isDonation ? 'donation' : 'subscription');
  add(form, 'metadata[cove_plan]', isDonation ? 'donation' : plan);
  add(form, 'client_reference_id', user?.id ?? '');
  if (user?.id) {
    add(form, 'metadata[cove_user_id]', user.id);
    add(form, 'subscription_data[metadata][cove_user_id]', user.id);
    add(form, 'subscription_data[metadata][cove_plan]', plan);
  }
  if (user?.stripe_customer_id) {
    add(form, 'customer', user.stripe_customer_id);
  } else if (user?.email) {
    add(form, 'customer_email', user.email);
  }
  if (isDonation) {
    add(form, 'submit_type', 'donate');
    add(form, 'customer_creation', 'if_required');
  }

  const session = await stripePost('/v1/checkout/sessions', form);
  if (!session?.url) {
    const error = new Error('Stripe did not return a checkout link.');
    error.status = 502;
    throw error;
  }
  return { url: session.url, id: session.id };
}

/**
 * Change an existing subscription to another monthly plan. Updating the
 * subscription item replaces its price, so there is only ever one paid
 * subscription per account. Proration is handled on the next invoice.
 */
export async function changePlan({ user, plan }) {
  if (!PLANS[plan] || plan === 'free') {
    const error = new Error('That plan is not available.');
    error.status = 400;
    throw error;
  }
  if (!user?.stripe_subscription_id) {
    const error = new Error('There is no paid subscription to change.');
    error.status = 400;
    throw error;
  }
  const current = await stripeGet(
    `/v1/subscriptions/${encodeURIComponent(user.stripe_subscription_id)}`,
  );
  const itemId = current?.items?.data?.[0]?.id;
  if (!itemId) {
    const error = new Error('Stripe did not return a subscription item.');
    error.status = 502;
    throw error;
  }
  const form = new URLSearchParams();
  add(form, 'items[0][id]', itemId);
  add(form, 'items[0][quantity]', '1');
  add(form, 'items[0][price_data][currency]', 'usd');
  add(form, 'items[0][price_data][unit_amount]', PLANS[plan].priceCents);
  add(form, 'items[0][price_data][recurring][interval]', 'month');
  add(form, 'items[0][price_data][product_data][name]', PLANS[plan].name);
  add(
    form,
    'items[0][price_data][product_data][description]',
    `${PLANS[plan].servers} servers, billed every month.`,
  );
  add(form, 'proration_behavior', 'create_prorations');
  add(form, 'metadata[cove_kind]', 'subscription');
  add(form, 'metadata[cove_plan]', plan);
  add(form, 'metadata[cove_user_id]', user.id);
  const updated = await stripePost(
    `/v1/subscriptions/${encodeURIComponent(user.stripe_subscription_id)}`,
    form,
  );
  await applySubscription(updated);
  return { plan };
}

/** A Stripe-hosted page for invoices, cards and cancellation. */
export async function createPortal(customerId) {
  if (!customerId) {
    const error = new Error('There is no paid subscription to manage.');
    error.status = 400;
    throw error;
  }
  const form = new URLSearchParams();
  add(form, 'customer', customerId);
  add(form, 'return_url', `${siteOrigin()}/settings/account`);
  const session = await stripePost('/v1/billing_portal/sessions', form);
  if (!session?.url) {
    const error = new Error('Stripe did not return a billing link.');
    error.status = 502;
    throw error;
  }
  return session.url;
}

/** The paid plan a live Stripe subscription actually bills for. */
export function subscriptionPlan(subscription) {
  const item = subscription?.items?.data?.[0];
  const price = item?.price;
  const rawAmount = price?.unit_amount ?? price?.unit_amount_decimal ?? item?.plan?.amount;
  if (rawAmount !== undefined && rawAmount !== null) {
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount)) return '';
    const match = Object.values(PLANS).find(
      (entry) => entry.id !== 'free' && entry.priceCents === amount,
    );
    return match?.id ?? '';
  }
  const plan = String(subscription?.metadata?.cove_plan ?? '');
  return plan && plan !== 'free' && PLANS[plan] ? plan : '';
}

/**
 * Reads a completed Checkout session from Stripe. The success redirect and
 * the webhook both use this shape. A browser session id is not trusted by
 * itself; Stripe must say that it is paid and belongs to this account.
 */
export async function confirmCheckout({ user, sessionId }) {
  if (!/^cs_[A-Za-z0-9_]+$/.test(String(sessionId ?? ''))) {
    const error = new Error('That checkout is not valid.');
    error.status = 400;
    throw error;
  }
  const session = await stripeGet(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
  const owner = String(session?.metadata?.cove_user_id ?? session?.client_reference_id ?? '');
  if (user?.id && owner && owner !== user.id) {
    const error = new Error('That checkout belongs to another account.');
    error.status = 403;
    throw error;
  }
  const kind = String(session?.metadata?.cove_kind ?? '');
  if (kind === 'donation') {
    if (session?.payment_status !== 'paid') {
      const error = new Error('That donation is not paid yet.');
      error.status = 400;
      throw error;
    }
    await run(
      `INSERT INTO donations (session_id, user_id, amount_cents, currency, status, created_at)
       VALUES ($1, $2, $3, $4, 'paid', $5)
       ON CONFLICT (session_id) DO NOTHING`,
      [session.id, user?.id ?? null, Number(session.amount_total) || 0, String(session.currency ?? 'usd'), Date.now()],
    );
    return { kind, amountCents: Number(session.amount_total) || 0 };
  }
  if (kind !== 'subscription' || !user?.id) {
    const error = new Error('That checkout is not a plan.');
    error.status = 400;
    throw error;
  }
  if (!owner || owner !== user.id) {
    const error = new Error(owner ? 'That checkout belongs to another account.' : 'That checkout is not valid.');
    error.status = owner ? 403 : 400;
    throw error;
  }
  if (
    session?.status !== 'complete' ||
    !['paid', 'no_payment_required'].includes(session?.payment_status)
  ) {
    const error = new Error('The payment is not complete yet.');
    error.status = 400;
    throw error;
  }
  if (session?.mode !== 'subscription') {
    const error = new Error('That checkout is not a plan.');
    error.status = 400;
    throw error;
  }
  const subscriptionId =
    typeof session?.subscription === 'string' && /^[A-Za-z0-9_]+$/.test(session.subscription)
      ? session.subscription
      : '';
  if (!subscriptionId) {
    const error = new Error('That checkout has no subscription.');
    error.status = 400;
    throw error;
  }
  const subscription = await stripeGet(
    `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
  );
  if (!['active', 'trialing', 'past_due'].includes(String(subscription?.status))) {
    const error = new Error('That subscription is no longer active.');
    error.status = 409;
    throw error;
  }
  const subscriptionOwner = String(subscription?.metadata?.cove_user_id ?? '');
  if (subscriptionOwner && subscriptionOwner !== user.id) {
    const error = new Error('That checkout belongs to another account.');
    error.status = 403;
    throw error;
  }
  const plan = subscriptionPlan(subscription);
  if (!plan) {
    const error = new Error('That subscription has no active paid plan.');
    error.status = 409;
    throw error;
  }
  const account = await one('SELECT stripe_subscription_id FROM users WHERE id = $1', [user.id]);
  if (
    account?.stripe_subscription_id &&
    account.stripe_subscription_id !== subscriptionId
  ) {
    const error = new Error('That checkout is not for your current subscription.');
    error.status = 409;
    throw error;
  }
  const changed = await grantBusiness(user.id, plan, session.customer, subscriptionId);
  if (!changed) {
    const error = new Error('Your subscription changed. Refresh and try again.');
    error.status = 409;
    throw error;
  }
  return { kind, plan };
}

/** The signed-in account's plan and billing state. */
export async function billingSummary(user) {
  let current = user;
  // A cancellation through the Stripe portal has no app callback. A settings
  // read is a good moment to ask Stripe for the real state once.
  if (billingConfigured() && user.stripe_subscription_id) {
    try {
      const subscription = await stripeGet(
        `/v1/subscriptions/${encodeURIComponent(user.stripe_subscription_id)}`,
      );
      await applySubscription(subscription);
      current = (await one('SELECT * FROM users WHERE id = $1', [user.id])) ?? user;
    } catch {
      // Keep the saved copy if Stripe is briefly unavailable.
    }
  }
  const limits = PLANS[current.plan] ?? PLANS.free;
  return {
    configured: billingConfigured(),
    plan: limits.id,
    planName: limits.name,
    renewsAt: current.plan_renews_at ? Number(current.plan_renews_at) : null,
    canManage: Boolean(current.stripe_customer_id),
    termsVersion: PLAN_TERMS_VERSION,
    termsAccepted:
      current.plan_terms_version === PLAN_TERMS_VERSION &&
      Boolean(current.plan_terms_accepted_at),
    termsAcceptedAt: current.plan_terms_accepted_at
      ? Number(current.plan_terms_accepted_at)
      : null,
    plans: Object.values(PLANS).map((entry) => ({
      id: entry.id,
      name: entry.name,
      priceCents: entry.priceCents,
      servers: entry.servers,
      blurb: entry.blurb,
      features: entry.features,
    })),
    donationAmounts: DONATION_AMOUNTS,
  };
}

/** Stripe signature check: HMAC of "<timestamp>.<raw body>". */
export function verifyStripeSignature(rawBody, header, secret) {
  if (!rawBody || !header || !secret) return false;
  const parts = String(header).split(',');
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index);
    const value = part.slice(index + 1);
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !signatures.length) return false;
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]))
    .digest('hex');
  const left = Buffer.from(expected, 'hex');
  return signatures.some((value) => {
    const right = Buffer.from(String(value), 'hex');
    return right.length === left.length && crypto.timingSafeEqual(left, right);
  });
}

function eventTimeMs(value) {
  const at = Number(value);
  return Number.isFinite(at) && at > 0 ? at : 0;
}

async function grantBusiness(userId, plan, customerId, subscriptionId, eventAtMs = null) {
  if (!userId) return false;
  const at = eventTimeMs(eventAtMs);
  const changed = await run(
    `UPDATE users
        SET plan = $1,
            stripe_customer_id = COALESCE($2, stripe_customer_id),
            stripe_subscription_id = COALESCE($3, stripe_subscription_id),
            stripe_subscription_event_at = GREATEST(stripe_subscription_event_at, $5::bigint)
      WHERE id = $4
        AND ($5::bigint = 0 OR stripe_subscription_event_at = 0 OR stripe_subscription_event_at < $5::bigint)
        AND ($5::bigint > 0
             OR COALESCE(stripe_subscription_event_at, 0) = 0
             OR ($3::text IS NOT NULL AND stripe_subscription_id = $3::text))`,
    [PLANS[plan] ? plan : 'free', customerId || null, subscriptionId || null, userId, at],
  );
  return Number(changed) > 0;
}

async function applySubscription(object, deleted = false, eventAtMs = null) {
  const userId = object?.metadata?.cove_user_id ?? null;
  const customerId = object?.customer ?? null;
  const eventAt = eventTimeMs(eventAtMs);
  await tx(async (client) => {
    let account = null;
    if (userId) {
      const result = await client.query(
        `SELECT id, plan, stripe_subscription_id,
                COALESCE(stripe_subscription_event_at, 0)::bigint AS event_at
           FROM users WHERE id = $1 FOR UPDATE`,
        [userId],
      );
      account = result.rows[0] ?? null;
    }
    if (!account && customerId) {
      const result = await client.query(
        `SELECT id, plan, stripe_subscription_id,
                COALESCE(stripe_subscription_event_at, 0)::bigint AS event_at
           FROM users WHERE stripe_customer_id = $1 FOR UPDATE`,
        [customerId],
      );
      account = result.rows[0] ?? null;
    }
    if (!account) return;
    // Ignore an older subscription that still sends events after a replacement.
    // It must not downgrade or overwrite the subscription the account uses now.
    if (
      account.stripe_subscription_id &&
      object?.id &&
      account.stripe_subscription_id !== object.id
    ) {
      return;
    }
    const lastEventAt = Number(account.event_at) || 0;
    if (eventAt === 0 && lastEventAt > 0 && !account.stripe_subscription_id) return;
    if (eventAt > 0 && lastEventAt > eventAt) return;
    // Stripe event times are whole seconds, so a stale update can share the
    // delete timestamp. Do not let it reactivate a canceled subscription.
    if (
      eventAt > 0 &&
      !deleted &&
      lastEventAt > 0 &&
      lastEventAt === eventAt &&
      !account.stripe_subscription_id
    ) {
      return;
    }
    const statusActive =
      !deleted && ['active', 'trialing', 'past_due'].includes(String(object?.status));
    const billedPlan = statusActive ? subscriptionPlan(object) : '';
    const active = Boolean(billedPlan);
    const plan = active ? billedPlan : 'free';
    // Stripe moved the billing period onto each subscription item in its
    // 2025-03-31 API. Keep the old top-level field as a fallback for older events.
    const renews = Number(
      object?.items?.data?.[0]?.current_period_end ?? object?.current_period_end,
    );
    await client.query(
      `UPDATE users
          SET plan = $1,
              stripe_customer_id = COALESCE($2, stripe_customer_id),
              stripe_subscription_id = $3,
              plan_renews_at = $4,
              stripe_subscription_event_at = GREATEST(stripe_subscription_event_at, $6::bigint)
        WHERE id = $5`,
      [
        plan,
        customerId,
        active ? object.id : null,
        Number.isFinite(renews) && renews > 0 ? renews * 1000 : null,
        account.id,
        eventAt,
      ],
    );
  });
}

async function handleEvent(event, eventAtMs = null) {
  if (String(process.env.NODE_ENV ?? '') === 'production' && event?.livemode !== true) {
    return;
  }
  const object = event?.data?.object ?? {};
  if (event?.type === 'checkout.session.completed') {
    const kind = object?.metadata?.cove_kind;
    const mode = String(object?.mode ?? '');
    const paymentStatus = String(object?.payment_status ?? '');
    if (kind === 'donation' && mode === 'payment' && paymentStatus === 'paid') {
      await run(
        `INSERT INTO donations (session_id, user_id, amount_cents, currency, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (session_id) DO NOTHING`,
        [
          object.id,
          object.metadata?.cove_user_id ?? null,
          Number(object.amount_total) || 0,
          String(object.currency ?? 'usd'),
          'paid',
          Date.now(),
        ],
      );
    } else if (
      kind === 'subscription' &&
      mode === 'subscription' &&
      ['paid', 'no_payment_required'].includes(paymentStatus)
    ) {
      const userId = String(object.metadata?.cove_user_id ?? '');
      const subscriptionId =
        typeof object.subscription === 'string' && /^[A-Za-z0-9_]+$/.test(object.subscription)
          ? object.subscription
          : '';
      if (userId && subscriptionId) {
        const subscription = await stripeGet(
          `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
        );
        const status = String(subscription?.status ?? '');
        const owner = String(subscription?.metadata?.cove_user_id ?? '');
        const plan = subscriptionPlan(subscription);
        if (
          ['active', 'trialing', 'past_due'].includes(status) &&
          (!owner || owner === userId) &&
          plan
        ) {
          await grantBusiness(
            userId,
            plan,
            object.customer,
            subscriptionId,
            eventAtMs,
          );
        }
      }
    }
  }
  if (
    event?.type === 'customer.subscription.created' ||
    event?.type === 'customer.subscription.updated'
  ) {
    await applySubscription(object, false, eventAtMs);
  }
  if (event?.type === 'customer.subscription.deleted') {
    await applySubscription(object, true, eventAtMs);
  }
}

/**
 * Stripe's webhook. The body must be the raw bytes, never parsed JSON, or the
 * signature cannot prove that Stripe sent it.
 */
export async function stripeWebhook(req, res) {
  const key = secretKey();
  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (!key || !webhookSecret) {
    res.status(503).json({ error: 'Billing webhook is not configured.' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!verifyStripeSignature(raw, req.headers['stripe-signature'], webhookSecret)) {
    res.status(400).json({ error: 'Bad Stripe signature.' });
    return;
  }
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'Bad Stripe event.' });
    return;
  }
  const id = String(event?.id ?? '');
  if (!id) {
    res.status(400).json({ error: 'Bad Stripe event.' });
    return;
  }
  // Keep event handling idempotent. Stripe retries a failed delivery, and the
  // same event must not create a second donation row or subscription change.
  const seen = await one('SELECT 1 AS seen FROM stripe_events WHERE id = $1', [id]);
  if (seen) {
    res.json({ received: true });
    return;
  }
  const eventAtMs = eventTimeMs(Number(event?.created) * 1000);
  try {
    await handleEvent(event, eventAtMs);
    await run(
      'INSERT INTO stripe_events (id, type, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [id, String(event.type ?? ''), Date.now()],
    );
    res.json({ received: true });
  } catch (error) {
    console.error('[stripe] webhook failed', error?.message ?? error);
    res.status(500).json({ error: 'Webhook failed.' });
  }
}
