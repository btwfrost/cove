// Proves the limiter counts each forwarded visitor address on its own.
// Run against a local server: TRUST_PROXY=true COVE_RATE_LIMIT=on node server/index.mjs
const BASE = process.env.BASE || 'http://127.0.0.1:8799';

async function burst(ip, count) {
  const statuses = [];
  for (let i = 0; i < count; i += 1) {
    const res = await fetch(`${BASE}/api/names/policy`, {
      headers: { 'x-forwarded-for': `${ip}, 172.16.0.1` },
    });
    statuses.push({ status: res.status, remaining: res.headers.get('x-ratelimit-remaining') });
  }
  return statuses;
}

const noisy = await burst('203.0.113.9', 305);
const quiet = await burst('198.51.100.4', 5);

const noisy429 = noisy.filter((one) => one.status === 429).length;
const quiet429 = quiet.filter((one) => one.status === 429).length;
console.log(
  JSON.stringify(
    {
      noisy: { first: noisy[0], last: noisy.at(-1), blocked: noisy429 },
      quiet: { first: quiet[0], last: quiet.at(-1), blocked: quiet429 },
    },
    null,
    1,
  ),
);
process.exit(noisy429 > 0 && quiet429 === 0 ? 0 : 1);
