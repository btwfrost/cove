import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

// A tiny Stripe stand-in. The real client only needs a URL and a JSON answer.
const calls = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    calls.push({ url: req.url, body: new URLSearchParams(body) });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/checkout/sessions') {
      res.end(JSON.stringify({ id: 'cs_test_123', url: 'https://checkout.stripe.test/session' }));
      return;
    }
    if (req.url === '/v1/billing_portal/sessions') {
      res.end(JSON.stringify({ url: 'https://billing.stripe.test/session' }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
process.env.STRIPE_API = 'sk_test_fake';
process.env.STRIPE_API_BASE = `http://127.0.0.1:${port}`;
process.env.SITE_ORIGIN = 'https://cove.test';

const { createCheckout, createPortal, subscriptionPlan, verifyStripeSignature } = await import(
  '../../server/billing.mjs'
);
const { billingUser } = await import('../../server/routes/billing.mjs');

test.after(() => server.close());

test('checkout makes a monthly subscription with the right plan', async () => {
  const result = await createCheckout({
    user: { id: 'user-1', email: 'one@example.test' },
    plan: 'plus',
  });
  assert.equal(result.url, 'https://checkout.stripe.test/session');
  const sent = calls.at(-1).body;
  assert.equal(sent.get('mode'), 'subscription');
  assert.equal(sent.get('line_items[0][price_data][unit_amount]'), '500');
  assert.equal(sent.get('line_items[0][price_data][recurring][interval]'), 'month');
  assert.equal(sent.get('allowed_payment_method_types[0]'), 'card');
  assert.equal(sent.get('payment_method_types[0]'), null);
  assert.equal(sent.get('metadata[cove_plan]'), 'plus');
  assert.equal(sent.get('metadata[cove_user_id]'), 'user-1');
  assert.match(sent.get('success_url'), /session_id=\{CHECKOUT_SESSION_ID\}/);
});

test('a donation is a one-time payment and needs no account', async () => {
  const result = await createCheckout({ plan: 'donation', donationCents: 1000 });
  assert.equal(result.id, 'cs_test_123');
  const sent = calls.at(-1).body;
  assert.equal(sent.get('mode'), 'payment');
  assert.equal(sent.get('line_items[0][price_data][unit_amount]'), '1000');
  assert.equal(sent.get('submit_type'), 'donate');
  assert.equal(sent.get('metadata[cove_kind]'), 'donation');
});

test('a live subscription price decides the paid plan', () => {
  assert.equal(
    subscriptionPlan({
      metadata: { cove_plan: 'pro' },
      items: { data: [{ price: { unit_amount: 500 } }] },
    }),
    'plus',
  );
  assert.equal(
    subscriptionPlan({
      metadata: { cove_plan: 'pro' },
      items: { data: [{ price: { unit_amount: 2500 } }] },
    }),
    '',
  );
  assert.equal(subscriptionPlan({ metadata: { cove_plan: 'pro' } }), 'pro');
  assert.equal(subscriptionPlan({ metadata: { cove_plan: 'free' } }), '');
});

test('a bad amount is refused before Stripe is called', async () => {
  const before = calls.length;
  await assert.rejects(() => createCheckout({ plan: 'donation', donationCents: 99 }), /donation/);
  assert.equal(calls.length, before);
});

test('the portal needs a Stripe customer', async () => {
  await assert.rejects(() => createPortal(null), /subscription/);
  const url = await createPortal('cus_test_1');
  assert.equal(url, 'https://billing.stripe.test/session');
  assert.equal(calls.at(-1).body.get('customer'), 'cus_test_1');
});

test('session Stripe ids are mapped for the billing helpers', () => {
  const user = billingUser({
    id: 'user-1',
    stripeCustomerId: 'cus_1',
    stripeSubscriptionId: 'sub_1',
  });
  assert.equal(user.stripe_customer_id, 'cus_1');
  assert.equal(user.stripe_subscription_id, 'sub_1');
});

test('Stripe signatures are checked over the raw body', () => {
  const secret = 'whsec_test';
  const raw = Buffer.from(JSON.stringify({ id: 'evt_test', type: 'checkout.session.completed' }));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), raw]))
    .digest('hex');
  assert.equal(verifyStripeSignature(raw, `t=${timestamp},v1=${signature}`, secret), true);
  assert.equal(verifyStripeSignature(raw, `t=${timestamp},v1=00`, secret), false);
  assert.equal(verifyStripeSignature(raw, `t=${timestamp - 1000},v1=${signature}`, secret), false);
});

test('Stripe signatures hash raw bytes, not lossy UTF-8 text', () => {
  const secret = 'whsec_test';
  const raw = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), raw]))
    .digest('hex');
  const lossy = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${raw.toString('utf8')}`)
    .digest('hex');
  assert.equal(verifyStripeSignature(raw, `t=${timestamp},v1=${signature}`, secret), true);
  assert.equal(verifyStripeSignature(raw, `t=${timestamp},v1=${lossy}`, secret), false);
});
