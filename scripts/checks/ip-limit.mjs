// Proves how the limiter picks its key.
//
// Spoof mode (default server): a faked forwarded address must not give a
// stranger a fresh bucket, so the second batch is blocked as well.
// Trusted mode: start the server with COVE_TRUST_FORWARDED=on to stand in for
// Cloudflare, and the two forwarded addresses get their own buckets.
const BASE = process.env.BASE || 'http://127.0.0.1:8799';
const trusted = process.argv.includes('--trusted');

async function burst(ip, count) {
  const statuses = [];
  for (let i = 0; i < count; i += 1) {
    const headers = { 'x-forwarded-for': `${ip}, 172.16.0.1`, 'cf-connecting-ip': ip };
    // Fly sets this itself. Keep it out of the trusted run so the forwarded
    // address is the only claim on the table.
    if (!trusted) headers['fly-client-ip'] = '10.0.0.1';
    const res = await fetch(`${BASE}/api/names/policy`, { headers });
    statuses.push({ status: res.status, remaining: Number(res.headers.get('x-ratelimit-remaining')) });
  }
  return statuses;
}

const first = await burst('203.0.113.9', 305);
const second = await burst('198.51.100.4', 6);

const firstBlocked = first.filter((one) => one.status === 429).length;
const secondBlocked = second.filter((one) => one.status === 429).length;
const summary = {
  mode: trusted ? 'trusted' : 'spoof',
  first: { blocked: firstBlocked, last: first.at(-1)?.status },
  second: { blocked: secondBlocked, firstRemaining: second[0]?.remaining },
};
console.log(JSON.stringify(summary, null, 1));

const ok = trusted ? firstBlocked > 0 && secondBlocked === 0 : firstBlocked > 0 && secondBlocked === second.length;
process.exit(ok ? 0 : 1);
