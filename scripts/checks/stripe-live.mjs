// Live read-only Stripe check using the repository's STRIPE_API secret.
// It verifies the key and the Cove webhook endpoint without creating or
// changing any Stripe object. It never prints keys, ids or customer data.
import assert from 'node:assert/strict';

const key = String(process.env.STRIPE_API ?? '').trim();
if (!key) {
  console.error('STRIPE_API is not set.');
  process.exit(2);
}
const base = String(process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');

async function stripeGet(path) {
  const response = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

const account = await stripeGet('/v1/account');
assert.ok(account.response.ok, `Stripe account check failed: HTTP ${account.response.status}`);
console.log(`ok   Stripe account answers (${/^sk_live/.test(key) ? 'live' : 'test'} key, HTTP ${account.response.status})`);

const webhooks = await stripeGet('/v1/webhook_endpoints?limit=100');
assert.ok(webhooks.response.ok, `Stripe webhook list failed: HTTP ${webhooks.response.status}`);
const endpoints = Array.isArray(webhooks.body?.data) ? webhooks.body.data : [];
const endpoint = endpoints.find((item) => item.url === 'https://covevoice.com/api/stripe/webhook');
assert.ok(endpoint, 'Cove Stripe webhook endpoint was not found');
assert.ok(Array.isArray(endpoint.enabled_events) && endpoint.enabled_events.length > 0, 'webhook has no events');
console.log(`ok   Stripe Cove webhook exists and is ${endpoint.status || 'unknown'} with ${endpoint.enabled_events.length} events`);

const prices = await stripeGet('/v1/prices?active=true&limit=1');
assert.ok(prices.response.ok, `Stripe price list failed: HTTP ${prices.response.status}`);
console.log('live Stripe read-only check passed');
