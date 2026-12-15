/** Payment redirects must be HTTPS Stripe pages, never javascript: or a lookalike host. */
export function paymentUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('The payment link was not valid.');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || (host !== 'stripe.com' && !host.endsWith('.stripe.com'))) {
    throw new Error('The payment link was not safe.');
  }
  return url.toString();
}
