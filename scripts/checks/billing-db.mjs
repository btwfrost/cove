import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

// Run against a disposable Postgres with DATABASE_URL. This checks the database
// side of the Stripe webhook: plan changes, donations, and duplicate events.
const dbUrl = String(process.env.DATABASE_URL ?? '').trim();
const localDb = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(dbUrl);
if (!localDb && process.env.COVE_BILLING_TEST !== '1') {
  console.error(
    'Use a disposable local Postgres with DATABASE_URL, or set COVE_BILLING_TEST=1 for another disposable database.',
  );
  process.exit(1);
}
process.env.STRIPE_API ||= 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';

const stripeCalls = [];
const stripeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    stripeCalls.push({ method: req.method, url: req.url, body: new URLSearchParams(body) });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/subscriptions/sub_test_1') {
      res.end(
        JSON.stringify({
          id: 'sub_test_1',
          customer: 'cus_test_1',
          status: 'active',
          metadata: { cove_user_id: userId, cove_plan: 'pro', cove_kind: 'subscription' },
          items: { data: [{ id: 'si_test_1', current_period_end: 1790000000 }] },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
});
await new Promise((resolve) => stripeServer.listen(0, '127.0.0.1', resolve));
process.env.STRIPE_API_BASE = `http://127.0.0.1:${stripeServer.address().port}`;

const db = await import('../../server/db.mjs');
const { changePlan, stripeWebhook } = await import('../../server/billing.mjs');
await db.initDb();

const userId = crypto.randomUUID();
const runId = userId.slice(0, 8);
await db.run(
  `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
   VALUES ($1, $2, 'Billing Test', 'x', '#3ee0bb', '1000', 'online', $3)`,
  [userId, `billing_${userId.slice(0, 8)}`, Date.now()],
);

function request(raw, event) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET)
    .update(`${timestamp}.${raw}`)
    .digest('hex');
  const response = {
    code: 200,
    body: null,
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  return {
    req: {
      body: Buffer.from(raw),
      headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` },
    },
    res: response,
    event,
  };
}

async function send(event) {
  const raw = JSON.stringify(event);
  const wrapped = request(raw, event);
  await stripeWebhook(wrapped.req, wrapped.res);
  return wrapped.res;
}

test.after(async () => {
  try {
    await db.run('DELETE FROM stripe_events WHERE id = ANY($1::text[])', [
      [`evt_sub_${runId}`, `evt_donation_${runId}`, `evt_sub_deleted_${runId}`],
    ]);
    await db.run('DELETE FROM donations WHERE session_id = $1', [`cs_donation_${runId}`]);
    await db.run('DELETE FROM users WHERE id = $1', [userId]);
  } catch {
    /* cleanup is best effort */
  }
  await db.closeDb();
  stripeServer.close();
});

test('checkout makes a subscription active', async () => {
  const event = {
    id: `evt_sub_${runId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_1',
        mode: 'subscription',
        customer: 'cus_test_1',
        subscription: 'sub_test_1',
        metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
      },
    },
  };
  const response = await send(event);
  assert.equal(response.code, 200);
  const user = await db.one('SELECT plan, stripe_customer_id, stripe_subscription_id FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'plus');
  assert.equal(user.stripe_customer_id, 'cus_test_1');
  assert.equal(user.stripe_subscription_id, 'sub_test_1');
});

test('a donation is recorded once', async () => {
  const event = {
    id: `evt_donation_${runId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: `cs_donation_${runId}`,
        amount_total: 500,
        currency: 'usd',
        payment_status: 'paid',
        metadata: { cove_kind: 'donation', cove_user_id: userId },
      },
    },
  };
  assert.equal((await send(event)).code, 200);
  assert.equal((await send(event)).code, 200, 'a retried event is harmless');
  const rows = await db.all('SELECT amount_cents FROM donations WHERE session_id = $1', [
    `cs_donation_${runId}`,
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount_cents, 500);
});

test('ending the subscription returns the account to free', async () => {
  const event = {
    id: `evt_sub_deleted_${runId}`,
    type: 'customer.subscription.deleted',
    data: {
      object: {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'canceled',
        metadata: { cove_user_id: userId, cove_plan: 'plus' },
      },
    },
  };
  assert.equal((await send(event)).code, 200);
  const user = await db.one('SELECT plan FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'free');
});

test('a plan change replaces the price on the same subscription', async () => {
  await db.run(
    `UPDATE users SET plan = 'plus', stripe_customer_id = 'cus_test_1',
       stripe_subscription_id = 'sub_test_1', plan_renews_at = NULL WHERE id = $1`,
    [userId],
  );
  const result = await changePlan({
    user: { id: userId, stripe_subscription_id: 'sub_test_1' },
    plan: 'pro',
  });
  assert.equal(result.plan, 'pro');
  const post = stripeCalls.findLast((call) => call.method === 'POST');
  assert.equal(post.url, '/v1/subscriptions/sub_test_1');
  assert.equal(post.body.get('items[0][id]'), 'si_test_1');
  assert.equal(post.body.get('items[0][price_data][unit_amount]'), '1000');
  assert.equal(post.body.get('metadata[cove_plan]'), 'pro');
  const user = await db.one(
    'SELECT plan, stripe_subscription_id, plan_renews_at FROM users WHERE id = $1',
    [userId],
  );
  assert.equal(user.plan, 'pro');
  assert.equal(user.stripe_subscription_id, 'sub_test_1');
  assert.equal(user.plan_renews_at, 1790000000000);
});

test('a bad signature is refused', async () => {
  const raw = JSON.stringify({ id: 'evt_bad', type: 'test' });
  const response = {
    code: 0,
    status(code) {
      this.code = code;
      return this;
    },
    json() {
      return this;
    },
  };
  await stripeWebhook({ body: Buffer.from(raw), headers: { 'stripe-signature': 't=1,v1=00' } }, response);
  assert.equal(response.code, 400);
});
