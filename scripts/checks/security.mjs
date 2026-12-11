/**
 * Security checks: a small set of holes that must stay closed.
 * Run with: node scripts/checks/security.mjs
 *
 * It boots a throwaway server on port 8791 with its own database
 * (`cove_security`), registers two accounts and asserts the basics:
 * no direct-object access to another person's conversation, no posting into a
 * server you are not in, no operator inbox for the public, real image sniffing,
 * HTML stored as text, a safe session cookie, and the security headers.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

const PORT = 8879;
const STUB_PORT = 8878;
const base = `http://127.0.0.1:${PORT}`;
const run = Date.now().toString(36).slice(-4);
const PASSWORD = 'security-check-123';

const testUrl = (() => {
  const url = new URL(String(process.env.DATABASE_URL ?? ''));
  url.pathname = '/cove_security';
  return url.toString();
})();

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function prepareDatabase() {
  const { default: pg } = await import('pg');
  const local = /127\.0\.0\.1|localhost/.test(String(process.env.DATABASE_URL));
  const ssl = local ? false : { rejectUnauthorized: false };
  for (const dbName of ['cove_security']) {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl });
    await admin.connect();
    const exists = await admin.query('SELECT 1 AS ok FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();

    const fresh = new pg.Client({ connectionString: testUrl, ssl });
    await fresh.connect();
    await fresh.query('DROP SCHEMA IF EXISTS public CASCADE');
    await fresh.query('CREATE SCHEMA public');
    await fresh.end();
  }
}

await prepareDatabase();

// A stub that says every bot check passed, so the test needs no Cloudflare.
const stub = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ success: true }));
});

await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));

const server = spawn(process.execPath, ['--env-file-if-exists=.env', 'server/index.mjs'], {
  cwd: path.resolve(import.meta.dirname, '..', '..'),
  env: {
    ...process.env,
    PORT: String(PORT),
    COVE_PORT: String(PORT),
    DATABASE_URL: testUrl,
    HOST: '127.0.0.1',
    ALLOW_SIGNUP: 'true',
    NODE_ENV: 'test',
    TRUST_PROXY: 'true',
    SITE_ORIGIN: `http://127.0.0.1:${PORT}`,
    TURNSTILE_SECRET_KEY: 'security-secret',
    TURNSTILE_SITE_KEY: 'security-site-key',
    TURNSTILE_VERIFY_URL: `http://127.0.0.1:${STUB_PORT}/siteverify`,
    OPERATOR_USERNAME: `operator_${run}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (chunk) => (serverLog += String(chunk)));
server.stderr.on('data', (chunk) => (serverLog += String(chunk)));

async function waitForHealth() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function call(method, route, { body, cookie, headers = {}, raw } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      origin: base,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : raw,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { text: text.slice(0, 120) };
  }
  return {
    status: res.status,
    data,
    text,
    cookie: (res.headers.getSetCookie?.() ?? []).map((one) => one.split(';')[0]).join('; '),
    setCookie: res.headers.getSetCookie?.() ?? [],
    headers: res.headers,
  };
}

const up = await waitForHealth();
check('server boots on a fresh database', up, serverLog.slice(-400));
if (!up) {
  
// Drop the temporary database now that its client is closed.
try {
  const { default: pg } = await import('pg');
  const local = /127.0.0.1|localhost/.test(String(process.env.DATABASE_URL));
  const ssl = local ? false : { rejectUnauthorized: false };
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS cove_security');
  await admin.end();
} catch {
  // Best effort: a busy connection is not a failed check.
}

server.kill();
  stub.close();
  process.exit(1);
}

const signedOut = await call('GET', '/api/reports');
check('operator inbox needs a session (401)', signedOut.status === 401, `got ${signedOut.status}`);

const a = await call('POST', '/api/auth/register', {
  body: { username: `sec_a_${run}`, displayName: `sec_a_${run}`, password: PASSWORD, turnstileToken: 'x' },
});
const b = await call('POST', '/api/auth/register', {
  body: { username: `sec_b_${run}`, displayName: `sec_b_${run}`, password: PASSWORD, turnstileToken: 'x' },
});
check('two accounts register', a.status === 201 && b.status === 201, `${a.status}/${b.status}`);
if (a.status !== 201 || b.status !== 201) {
  console.log(serverLog.slice(-600));
  server.kill();
  stub.close();
  process.exit(1);
}
const cookieA = a.cookie;
const cookieB = b.cookie;

check('operator inbox refuses a normal account (403)', (await call('GET', '/api/reports', { cookie: cookieA })).status === 403);
check('contact inbox refuses a normal account (403)', (await call('GET', '/api/contact', { cookie: cookieA })).status === 403);
check('people export refuses a normal account (403)', (await call('GET', '/api/admin/users.csv', { cookie: cookieA })).status === 403);

const setCookie = a.setCookie.join('\n');
check('session cookie is HttpOnly', /HttpOnly/i.test(setCookie), setCookie);
check('session cookie is SameSite', /SameSite=/i.test(setCookie), setCookie);

const bootA = await call('GET', '/api/bootstrap', { cookie: cookieA });
const bootB = await call('GET', '/api/bootstrap', { cookie: cookieB });
const guildA = bootA.data?.guilds?.[0];
const channelA = guildA?.channels?.find((one) => one.type === 'text');
// Friend gate: A may only open a DM with a friend, so the friendship is made
// through the real flow first.
await call('POST', '/api/friends/request', { cookie: cookieA, body: { username: `sec_b_${run}` } });
await call('POST', '/api/friends/accept', { cookie: cookieB, body: { userId: bootA.data.user.id } });
const dmOpen = await call('POST', '/api/dms', { cookie: cookieA, body: { userId: bootB.data.user.id } });
const dmId = dmOpen.data?.dm?.id ?? dmOpen.data?.id;

check('a direct message opens for a friend', Boolean(dmId), JSON.stringify(dmOpen.data).slice(0, 120));

// A third account is the real test: it is neither member of the DM.
const c = await call('POST', '/api/auth/register', {
  body: { username: `sec_c_${run}`, displayName: `sec_c_${run}`, password: PASSWORD, turnstileToken: 'x' },
});
const outsider = c.cookie;
const outsiderRead = await call('GET', `/api/dms/${dmId}/messages`, { cookie: outsider });
check('an outsider cannot read the DM by id', outsiderRead.status === 403 || outsiderRead.status === 404, `got ${outsiderRead.status}`);
const outsiderSend = await call('POST', `/api/dms/${dmId}/messages`, { cookie: outsider, body: { content: 'hello' } });
check('an outsider cannot write into the DM', outsiderSend.status === 403 || outsiderSend.status === 404, `got ${outsiderSend.status}`);

const outsiderPost = await call('POST', `/api/channels/${channelA?.id}/messages`, {
  cookie: outsider,
  body: { content: 'not my server' },
});
check(
  'an outsider cannot post into a channel of another server',
  outsiderPost.status === 403 || outsiderPost.status === 404,
  `got ${outsiderPost.status}`,
);
const outsiderReadChannel = await call('GET', `/api/channels/${channelA?.id}/messages`, { cookie: outsider });
check(
  'an outsider cannot read that channel',
  outsiderReadChannel.status === 403 || outsiderReadChannel.status === 404,
  `got ${outsiderReadChannel.status}`,
);

// Uploads are sniffed from the bytes, never from the header.
const fakePng = await call('POST', '/api/media?kind=message', {
  cookie: cookieA,
  headers: { 'content-type': 'image/png' },
  raw: Buffer.from('<html><script>alert(1)</script></html>'),
});
check('an upload with the wrong bytes is refused', fakePng.status === 415, `got ${fakePng.status}`);

// HTML must stay text: it comes back as JSON, never as HTML.
const htmlMessage = await call('POST', `/api/channels/${channelA?.id}/messages`, {
  cookie: cookieA,
  body: { content: '<img src=x onerror=alert(1)>' },
});
check('an HTML message is accepted as text', htmlMessage.status === 201, `got ${htmlMessage.status}`);
check(
  'an HTML message is answered as JSON, not HTML',
  String(htmlMessage.headers.get('content-type') ?? '').includes('application/json'),
  String(htmlMessage.headers.get('content-type')),
);
const readBack = await call('GET', `/api/channels/${channelA?.id}/messages`, { cookie: cookieA });
const stored = readBack.data?.messages?.find((one) => String(one.content).includes('onerror'));
check('the HTML is stored unchanged as text', Boolean(stored) && stored.content.includes('<img'), JSON.stringify(stored?.content ?? '').slice(0, 80));

// A signed-out request may not read media that belongs to a private chat.
const media = await call('POST', '/api/media?kind=message', {
  cookie: cookieA,
  headers: { 'content-type': 'image/png' },
  raw: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
});
if (media.status === 201) {
  const id = media.data.media.id;
  const anonymous = await fetch(`${base}/api/media/${id}`);
  check(
    'a chat picture needs a signed-in viewer',
    anonymous.status === 401,
    String(anonymous.status),
  );
  await anonymous.arrayBuffer();
  const signedIn = await fetch(`${base}/api/media/${id}`, { headers: { cookie: cookieA } });
  check(
    'media is served with nosniff and a fixed type',
    signedIn.status === 200 &&
      signedIn.headers.get('x-content-type-options') === 'nosniff' &&
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
        signedIn.headers.get('content-type'),
      ),
    `${signedIn.status} ${signedIn.headers.get('content-type')}`,
  );
  await signedIn.arrayBuffer();
}

const home = await fetch(`${base}/`);
await home.arrayBuffer();
const wanted = [
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'content-security-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
];
const present = wanted.filter((name) => home.headers.get(name));
check(`security headers on / (${present.length}/${wanted.length})`, present.length === wanted.length, wanted.filter((name) => !home.headers.get(name)).join(', '));

// A session token must die on sign-out.
await call('POST', '/api/auth/logout', { cookie: outsider });
const afterLogout = await call('GET', '/api/bootstrap', { cookie: outsider });
check('a token stops working after sign-out', afterLogout.status === 401, `got ${afterLogout.status}`);

// Clean up the three accounts and close their client.
try {
  const { default: pg } = await import('pg');
  const local = /127.0.0.1|localhost/.test(String(process.env.DATABASE_URL));
  const ssl = local ? false : { rejectUnauthorized: false };
  const client = new pg.Client({ connectionString: testUrl, ssl });
  await client.connect();
  await client.query("DELETE FROM users WHERE username LIKE 'sec\_%'");
  await client.end();
} catch {
  /* cleanup is best effort */
}

server.kill();
stub.close();
await new Promise((resolve) => setTimeout(resolve, 200));

// Drop the temporary database once nothing is connected to it.
try {
  const { default: pg } = await import('pg');
  const local = /127.0.0.1|localhost/.test(String(process.env.DATABASE_URL));
  const ssl = local ? false : { rejectUnauthorized: false };
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS cove_security');
  await admin.end();
} catch {
  /* best effort */
}

console.log(failures === 0 ? 'all security checks passed' : failures + ' security check(s) failed');
process.exit(failures === 0 ? 0 : 1);
