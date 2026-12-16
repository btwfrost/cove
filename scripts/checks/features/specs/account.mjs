// Feature checks for plan terms, onboarding, custom status and billing cancellation.
import assert from 'node:assert/strict';
import http from 'node:http';
import { apiFetch } from '../helpers.mjs';

export async function runAccountAndBillingChecks(ctx) {
  const { base, owner } = ctx;

  // A paid checkout needs a real tick on the plan terms. The server checks it
  // before Stripe, so no Stripe key is needed to prove the guard.
  const noTerms = await apiFetch(base, '/api/billing/checkout', {
    method: 'POST',
    cookie: owner,
    body: { plan: 'plus' },
  });
  assert.equal(noTerms.status, 400, `checkout without terms: ${JSON.stringify(noTerms.data)}`);

  // Hiding Get started follows the account, not only one browser.
  const dismissed = await apiFetch(base, '/api/me/onboarding/dismiss', {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.data));
  const dismissedBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.equal(dismissedBoot.data.user.onboardingDismissed, true);

  // A Discord-style custom status follows the account and can be changed one
  // half at a time, then cleared.
  const statusSet = await apiFetch(base, '/api/me', {
    method: 'PATCH',
    cookie: owner,
    body: { customStatusText: '  Building Cove  ', customStatusEmoji: '🛠️' },
  });
  assert.equal(statusSet.status, 200, `set custom status: ${JSON.stringify(statusSet.data)}`);
  assert.deepEqual(statusSet.data.user.customStatus, { text: 'Building Cove', emoji: '🛠️' });
  const statusTextOnly = await apiFetch(base, '/api/me', {
    method: 'PATCH',
    cookie: owner,
    body: { customStatusText: 'Still building' },
  });
  assert.deepEqual(statusTextOnly.data.user.customStatus, {
    text: 'Still building',
    emoji: '🛠️',
  });
  const statusBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.deepEqual(statusBoot.data.user.customStatus, {
    text: 'Still building',
    emoji: '🛠️',
  });
  const statusCleared = await apiFetch(base, '/api/me', {
    method: 'PATCH',
    cookie: owner,
    body: { customStatusText: '', customStatusEmoji: '' },
  });
  assert.equal(statusCleared.data.user.customStatus, null, 'an empty status clears it');

  // Account deletion must stop a paid plan before the row goes away.
  const stripeSeen = [];
  const fakeStripe = http.createServer((req, res) => {
    stripeSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (String(req.url).includes('sub_fail')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fake failure' } }));
      return;
    }
    if (String(req.url).includes('sub_gone')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no such subscription' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'sub_test', status: 'canceled' }));
  });
  await new Promise((resolve) => fakeStripe.listen(0, '127.0.0.1', resolve));
  const stripePort = fakeStripe.address().port;
  const oldStripeApi = process.env.STRIPE_API;
  const oldStripeBase = process.env.STRIPE_API_BASE;
  process.env.STRIPE_API = 'sk_test_fake';
  process.env.STRIPE_API_BASE = `http://127.0.0.1:${stripePort}`;
  try {
    const { cancelSubscriptionNow } = await import('../../../../server/billing.mjs');
    await cancelSubscriptionNow('sub_test');
    assert.equal(stripeSeen[0].method, 'DELETE');
    assert.equal(stripeSeen[0].url, '/v1/subscriptions/sub_test');
    assert.equal(stripeSeen[0].auth, 'Bearer sk_test_fake');
    await cancelSubscriptionNow('sub_gone');
    await assert.rejects(() => cancelSubscriptionNow('sub_fail'), /fake failure/);
  } finally {
    await new Promise((resolve) => fakeStripe.close(resolve));
    if (oldStripeApi === undefined) delete process.env.STRIPE_API;
    else process.env.STRIPE_API = oldStripeApi;
    if (oldStripeBase === undefined) delete process.env.STRIPE_API_BASE;
    else process.env.STRIPE_API_BASE = oldStripeBase;
  }
}
