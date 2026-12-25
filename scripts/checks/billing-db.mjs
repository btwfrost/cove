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
let liveSubscription = null;
const stripeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    stripeCalls.push({ method: req.method, url: req.url, body: new URLSearchParams(body) });
    res.setHeader('content-type', 'application/json');
    const path = String(req.url).split('?')[0];
    if (path === '/v1/subscriptions/sub_test_1') {
      if (!liveSubscription) {
        liveSubscription = {
          id: 'sub_test_1',
          customer: 'cus_test_1',
          status: 'active',
          metadata: { cove_user_id: userId, cove_plan: 'plus', cove_kind: 'subscription' },
          items: {
            data: [
              {
                id: 'si_test_1',
                current_period_end: 1790000000,
                price: { unit_amount: 500, recurring: { interval: 'month' } },
              },
            ],
          },
        };
      }
      if (req.method === 'POST') {
        const params = new URLSearchParams(body);
        const amount = Number(params.get('items[0][price_data][unit_amount]'));
        if (Number.isFinite(amount) && amount > 0) {
          liveSubscription.items.data[0].price = {
            unit_amount: amount,
            recurring: { interval: 'month' },
          };
        }
        const plan = params.get('metadata[cove_plan]');
        if (plan) liveSubscription.metadata.cove_plan = plan;
      }
      res.end(JSON.stringify(liveSubscription));
      return;
    }
    if (path === '/v1/subscriptions/sub_inactive_1') {
      res.end(
        JSON.stringify({
          id: 'sub_inactive_1',
          customer: 'cus_test_1',
          status: 'canceled',
          metadata: { cove_user_id: userId, cove_plan: 'plus', cove_kind: 'subscription' },
        }),
      );
      return;
    }
    if (path === '/v1/subscriptions/sub_other_owner') {
      res.end(
        JSON.stringify({
          id: 'sub_other_owner',
          customer: 'cus_test_1',
          status: 'active',
          metadata: { cove_user_id: 'someone-else', cove_plan: 'plus', cove_kind: 'subscription' },
        }),
      );
      return;
    }
    if (path.startsWith('/v1/checkout/sessions/')) {
      const id = path.slice('/v1/checkout/sessions/'.length);
      const sessions = {
        cs_paid: {
          id,
          status: 'complete',
          payment_status: 'paid',
          mode: 'subscription',
          customer: 'cus_test_1',
          subscription: 'sub_test_1',
          metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
        },
        cs_incomplete: {
          id,
          status: 'open',
          payment_status: 'unpaid',
          mode: 'subscription',
          customer: 'cus_test_1',
          subscription: 'sub_test_1',
          metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
        },
        cs_canceled_sub: {
          id,
          status: 'complete',
          payment_status: 'paid',
          mode: 'subscription',
          customer: 'cus_test_1',
          subscription: 'sub_inactive_1',
          metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
        },
        cs_other_owner: {
          id,
          status: 'complete',
          payment_status: 'paid',
          mode: 'subscription',
          customer: 'cus_test_1',
          subscription: 'sub_other_owner',
          metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
        },
        cs_old_pro: {
          id,
          status: 'complete',
          payment_status: 'paid',
          mode: 'subscription',
          customer: 'cus_test_1',
          subscription: 'sub_test_1',
          metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'pro' },
        },
      };
      const session = sessions[id];
      if (session) {
        res.end(JSON.stringify(session));
        return;
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
});
await new Promise((resolve) => stripeServer.listen(0, '127.0.0.1', resolve));
process.env.STRIPE_API_BASE = `http://127.0.0.1:${stripeServer.address().port}`;

const db = await import('../../server/db.mjs');
const { billingSummary, changePlan, confirmCheckout, stripeWebhook } = await import('../../server/billing.mjs');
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
    await db.run('DELETE FROM stripe_events WHERE id LIKE $1', [`%${runId}%`]);
    await db.run('DELETE FROM donations WHERE session_id = $1', [`cs_donation_${runId}`]);
    await db.run('DELETE FROM users WHERE id = $1', [userId]);
  } catch {
    /* cleanup is best effort */
  }
  await db.closeDb();
  stripeServer.close();
});

const baseCreated = Math.floor(Date.now() / 1000) - 100;

test('checkout makes a subscription active', async () => {
  const event = {
    id: `evt_sub_${runId}`,
    type: 'checkout.session.completed',
    created: baseCreated,
    data: {
      object: {
        id: 'cs_test_1',
        mode: 'subscription',
        payment_status: 'paid',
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
    created: baseCreated,
    data: {
      object: {
        id: `cs_donation_${runId}`,
        mode: 'payment',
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
    created: baseCreated + 20,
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

test('a stale update with the delete timestamp does not reactivate', async () => {
  const event = {
    id: `evt_stale_update_${runId}`,
    type: 'customer.subscription.updated',
    created: baseCreated + 20,
    data: {
      object: {
        id: 'sub_test_1',
        customer: 'cus_test_1',
        status: 'active',
        metadata: { cove_user_id: userId, cove_plan: 'plus' },
      },
    },
  };
  assert.equal((await send(event)).code, 200);
  const user = await db.one(
    'SELECT plan, stripe_subscription_id FROM users WHERE id = $1',
    [userId],
  );
  assert.equal(user.plan, 'free');
  assert.equal(user.stripe_subscription_id, null);
});

test('a live refresh does not reactivate after a newer cancellation', async () => {
  const summary = await billingSummary({
    id: userId,
    plan: 'free',
    stripe_customer_id: 'cus_test_1',
    stripe_subscription_id: 'sub_test_1',
  });
  assert.equal(summary.plan, 'free');
  const user = await db.one(
    'SELECT plan, stripe_subscription_id FROM users WHERE id = $1',
    [userId],
  );
  assert.equal(user.plan, 'free');
  assert.equal(user.stripe_subscription_id, null);
});

test('an unpaid checkout webhook does not grant a plan', async () => {
  await db.run("UPDATE users SET plan = 'free', stripe_subscription_id = NULL WHERE id = $1", [userId]);
  const event = {
    id: `evt_unpaid_${runId}`,
    type: 'checkout.session.completed',
    created: baseCreated + 30,
    data: {
      object: {
        id: 'cs_unpaid',
        mode: 'subscription',
        payment_status: 'unpaid',
        customer: 'cus_test_1',
        subscription: 'sub_test_1',
        metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
      },
    },
  };
  assert.equal((await send(event)).code, 200);
  const user = await db.one('SELECT plan FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'free');
});

test('confirm refuses incomplete, canceled or foreign checkouts', async () => {
  await db.run(
    "UPDATE users SET plan = 'free', stripe_subscription_id = NULL, stripe_subscription_event_at = 0 WHERE id = $1",
    [userId],
  );
  await assert.rejects(
    () => confirmCheckout({ user: { id: userId }, sessionId: 'cs_incomplete' }),
    /not complete/,
  );
  await assert.rejects(
    () => confirmCheckout({ user: { id: userId }, sessionId: 'cs_canceled_sub' }),
    /no longer active/,
  );
  await assert.rejects(
    () => confirmCheckout({ user: { id: userId }, sessionId: 'cs_other_owner' }),
    /another account/,
  );
  const paid = await confirmCheckout({ user: { id: userId }, sessionId: 'cs_paid' });
  assert.equal(paid.plan, 'plus');
  const callsBefore = stripeCalls.length;
  assert.ok(
    stripeCalls.slice(0, callsBefore).some((call) => call.url === '/v1/subscriptions/sub_test_1'),
    'confirm asks Stripe for the subscription',
  );
});

test('replaying an old checkout keeps the current subscribed plan', async () => {
  await changePlan({
    user: { id: userId, stripe_subscription_id: 'sub_test_1' },
    plan: 'plus',
  });
  const replayed = await confirmCheckout({ user: { id: userId }, sessionId: 'cs_old_pro' });
  assert.equal(replayed.plan, 'plus');
  let user = await db.one('SELECT plan, stripe_subscription_id FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'plus');
  assert.equal(user.stripe_subscription_id, 'sub_test_1');
  const event = {
    id: `evt_old_plan_${runId}`,
    type: 'checkout.session.completed',
    created: baseCreated + 35,
    data: {
      object: {
        id: 'cs_old_pro',
        mode: 'subscription',
        payment_status: 'paid',
        customer: 'cus_test_1',
        subscription: 'sub_test_1',
        metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'pro' },
      },
    },
  };
  assert.equal((await send(event)).code, 200);
  user = await db.one('SELECT plan, stripe_subscription_id FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'plus', 'a webhook replay cannot restore an old plan');
  assert.equal(user.stripe_subscription_id, 'sub_test_1');
});

test('confirm will not revive a canceled subscription', async () => {
  await db.run(
    "UPDATE users SET plan = 'free', stripe_subscription_id = NULL, stripe_subscription_event_at = $2 WHERE id = $1",
    [userId, Date.now()],
  );
  await assert.rejects(
    () => confirmCheckout({ user: { id: userId }, sessionId: 'cs_paid' }),
    /Refresh and try again/,
  );
  const user = await db.one('SELECT plan, stripe_subscription_id FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'free');
  assert.equal(user.stripe_subscription_id, null);
  await db.run('UPDATE users SET stripe_subscription_event_at = 0 WHERE id = $1', [userId]);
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

test('a production webhook ignores test-mode events', async () => {
  await db.run("UPDATE users SET plan = 'free', stripe_subscription_id = NULL WHERE id = $1", [userId]);
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const response = await send({
      id: `evt_test_mode_${runId}`,
      type: 'checkout.session.completed',
      livemode: false,
      created: baseCreated + 40,
      data: {
        object: {
          id: 'cs_test_mode',
          mode: 'subscription',
          payment_status: 'paid',
          customer: 'cus_test_1',
          subscription: 'sub_test_1',
          metadata: { cove_kind: 'subscription', cove_user_id: userId, cove_plan: 'plus' },
        },
      },
    });
    assert.equal(response.code, 200);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
  const user = await db.one('SELECT plan FROM users WHERE id = $1', [userId]);
  assert.equal(user.plan, 'free');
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
