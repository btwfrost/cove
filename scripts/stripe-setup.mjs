// Creates the Cove billing webhook in Stripe and prints its signing secret to
// $GITHUB_OUTPUT. It is run once by .github/workflows/stripe-setup.yml.
//
// The Stripe key is only read from the environment. This script prints counts,
// never the key or the signing secret.
import fs from 'node:fs';

const key = String(process.env.STRIPE_API ?? '').trim();
if (!key) {
  console.error('STRIPE_API is not set.');
  process.exit(2);
}
const endpoint = 'https://covevoice.com/api/stripe/webhook';
const headers = {
  authorization: `Bearer ${key}`,
  'content-type': 'application/x-www-form-urlencoded',
};
const events = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_failed',
];

const listed = await fetch('https://api.stripe.com/v1/webhook_endpoints?limit=100', { headers });
const list = await listed.json().catch(() => null);
if (!listed.ok) {
  console.error(`Stripe webhook list failed: ${listed.status}`);
  process.exit(2);
}
const existing = (list?.data ?? []).find((entry) => entry.url === endpoint);
if (existing) {
  console.log(`A webhook already exists (${existing.id}). Set its signing secret by hand.`);
  process.exit(3);
}

const form = new URLSearchParams();
form.set('url', endpoint);
form.set('description', 'Cove billing');
for (const event of events) form.append('enabled_events[]', event);

const created = await fetch('https://api.stripe.com/v1/webhook_endpoints', {
  method: 'POST',
  headers,
  body: form.toString(),
});
const body = await created.json().catch(() => null);
if (!created.ok || !body?.secret) {
  console.error(`Stripe webhook create failed: ${created.status}`);
  process.exit(2);
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `webhook_secret=${body.secret}\n`);
  console.log(`Created webhook ${body.id}. The signing secret was sent to the workflow output.`);
} else {
  console.error('No GITHUB_OUTPUT; refusing to print the signing secret.');
  process.exit(2);
}
