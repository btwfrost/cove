/**
 * Security checks: a small set of holes that must stay closed.
 * Run with: node scripts/checks/security.mjs
 *
 * It boots a throwaway server on a free local port with a unique throwaway
 * database, registers two accounts and asserts the basics:
 * no direct-object access to another person's conversation, no posting into a
 * server you are not in, no operator inbox for the public, real image sniffing,
 * HTML stored as text, a safe session cookie, and the security headers.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { freePort } from './free-port.mjs';

function envPort(name) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
}

const PORT = envPort('COVE_SECURITY_PORT') ?? (await freePort());
const base = `http://127.0.0.1:${PORT}`;
const run = `${Date.now().toString(36).slice(-4)}${process.pid.toString(36).slice(-3)}`;
const DB_NAME = `cove_security_${run}`;
const PASSWORD = 'security-check-123';

const testUrl = (() => {
  const url = new URL(String(process.env.DATABASE_URL ?? ''));
  url.pathname = `/${DB_NAME}`;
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

async function databaseClient(connectionString = process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  const local = /127\.0\.0\.1|localhost/.test(String(connectionString));
  const ssl = local ? false : { rejectUnauthorized: false };
  return new pg.Client({ connectionString, ssl });
}

async function dropDatabase() {
  try {
    const admin = await databaseClient();
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
    await admin.end();
  } catch {
    /* best effort */
  }
}

async function prepareDatabase() {
  const admin = await databaseClient();
  await admin.connect();
  const exists = await admin.query('SELECT 1 AS ok FROM pg_database WHERE datname = $1', [DB_NAME]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();

  const fresh = await databaseClient(testUrl);
  await fresh.connect();
  await fresh.query('DROP SCHEMA IF EXISTS public CASCADE');
  await fresh.query('CREATE SCHEMA public');
  await fresh.end();
}

let server = null;
let stub = null;
let serverLog = '';
try {
  await prepareDatabase();
  // A stub that says every bot check passed, so the test needs no Cloudflare.
  stub = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ success: true }));
  });

  await new Promise((resolve, reject) => {
    stub.once('error', reject);
    stub.listen(0, '127.0.0.1', resolve);
  });
  const stubAddress = stub.address();
  const STUB_PORT = typeof stubAddress === 'object' && stubAddress ? stubAddress.port : 0;

  server = spawn(process.execPath, ['--env-file-if-exists=.env', 'server/index.mjs'], {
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

  // Sends only the headers (plus the declared length) and waits for an answer.
  // A route that buffers the body first would hang until the timeout.
  function uploadStatusBeforeBody(route, cookie, declaredBytes) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        `${base}${route}`,
        {
          method: 'POST',
          timeout: 3000,
          headers: {
            origin: base,
            cookie,
            'content-type': 'application/octet-stream',
            'content-length': String(declaredBytes),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => {
            req.destroy();
            resolve(res.statusCode);
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('upload guard timed out'));
      });
      req.on('error', reject);
      req.flushHeaders();
    });
  }

  const up = await waitForHealth();
  check('server boots on a fresh database', up, serverLog.slice(-400));
  if (!up) throw new Error(`server did not boot: ${serverLog.slice(-400)}`);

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
    throw new Error(`accounts did not register: ${a.status}/${b.status} ${serverLog.slice(-600)}`);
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

  // A declared size over the kind limit must be refused from the headers, before
  // the upload bytes are read or buffered.
  let earlyUploadStatus = 0;
  try {
    earlyUploadStatus = await uploadStatusBeforeBody('/api/media?kind=emoji', cookieA, 2 * 1024 * 1024);
  } catch {
    earlyUploadStatus = -1;
  }
  check(
    'an upload over the kind limit is refused before its bytes are read',
    earlyUploadStatus === 413,
    `got ${earlyUploadStatus}`,
  );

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

  // Slow mode must cover file-only messages that use mediaIds, not only text.
  const slowSet = await call('PATCH', `/api/channels/${channelA?.id}/slowmode`, {
    cookie: cookieA,
    body: { seconds: 5 },
  });
  const slowFile = await call('POST', '/api/media?kind=file&name=slow.txt', {
    cookie: cookieA,
    headers: { 'content-type': 'application/octet-stream' },
    raw: Buffer.from('slow mode check'),
  });
  const slowFileId = slowFile.data?.media?.id;
  const slowFirst = await call('POST', `/api/channels/${channelA?.id}/messages`, {
    cookie: cookieA,
    body: { mediaIds: [slowFileId] },
  });
  const slowSecond = await call('POST', `/api/channels/${channelA?.id}/messages`, {
    cookie: cookieA,
    body: { mediaIds: [slowFileId] },
  });
  check(
    'slow mode covers file-only messages',
    slowSet.status === 200 && slowFile.status === 201 && slowFirst.status === 201 && slowSecond.status === 429,
    `${slowSet.status}/${slowFile.status}/${slowFirst.status}/${slowSecond.status}`,
  );
  await call('PATCH', `/api/channels/${channelA?.id}/slowmode`, {
    cookie: cookieA,
    body: { seconds: 0 },
  });

  // An admin without two-factor cannot change retention or slow mode when the
  // owner turns the rule on; the owner stays exempt.
  const invite = await call('POST', `/api/guilds/${guildA?.id}/invite`, { cookie: cookieA });
  const joined = await call('POST', `/api/invites/${invite.data?.code}`, { cookie: cookieB, body: {} });
  const promoted = await call('PATCH', `/api/guilds/${guildA?.id}/members/${bootB.data.user.id}`, {
    cookie: cookieA,
    body: { role: 'admin' },
  });
  const ruleOn = await call('PATCH', `/api/guilds/${guildA?.id}/admin-2fa`, {
    cookie: cookieA,
    body: { require: true },
  });
  const retentionBlocked = await call('PATCH', `/api/guilds/${guildA?.id}/retention`, {
    cookie: cookieB,
    body: { days: 30 },
  });
  const slowBlocked = await call('PATCH', `/api/channels/${channelA?.id}/slowmode`, {
    cookie: cookieB,
    body: { seconds: 5 },
  });
  check(
    'the admin two-factor rule covers retention and slow mode',
    joined.status === 200 && promoted.status === 200 && ruleOn.status === 200 && retentionBlocked.status === 403 && slowBlocked.status === 403,
    `invite ${invite.status} join ${joined.status} role ${promoted.status} rule ${ruleOn.status} retention ${retentionBlocked.status} slow ${slowBlocked.status}`,
  );
  await call('PATCH', `/api/guilds/${guildA?.id}/admin-2fa`, {
    cookie: cookieA,
    body: { require: false },
  });

  // A signed-out request may not read media that belongs to a private chat.
  const media = await call('POST', '/api/media?kind=message', {
    cookie: cookieA,
    headers: { 'content-type': 'image/png' },
    raw: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  });
  const mediaId = media.data?.media?.id;
  const anonymous = mediaId ? await fetch(`${base}/api/media/${mediaId}`) : null;
  check(
    'a chat picture needs a signed-in viewer',
    Boolean(mediaId) && anonymous.status === 401,
    mediaId ? String(anonymous.status) : `upload ${media.status}`,
  );
  if (anonymous) await anonymous.arrayBuffer();
  const signedIn = mediaId ? await fetch(`${base}/api/media/${mediaId}`, { headers: { cookie: cookieA } }) : null;
  check(
    'media is served with nosniff and a fixed type',
    Boolean(mediaId) &&
      signedIn.status === 200 &&
      signedIn.headers.get('x-content-type-options') === 'nosniff' &&
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
        signedIn.headers.get('content-type'),
      ),
    signedIn ? `${signedIn.status} ${signedIn.headers.get('content-type')}` : `upload ${media.status}`,
  );
  if (signedIn) await signedIn.arrayBuffer();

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

  // Public page helpers and shared modules must revalidate, and a public page
  // must not leak signed-in details into a shared cache.
  const helperFiles = [
    '/public-pages.js',
    '/public-shared.js',
    '/public-donate.js',
    '/public-contact.js',
    '/public-status.js',
    '/public-support.js',
    '/shared/statusView.js',
    '/shared/publicContent.js',
  ];
  const helperProblems = [];
  for (const helper of helperFiles) {
    const response = await fetch(`${base}${helper}`);
    const cache = response.headers.get('cache-control') ?? '';
    const type = response.headers.get('content-type') ?? '';
    await response.arrayBuffer();
    if (
      response.status !== 200 ||
      !/javascript/.test(type) ||
      !/max-age=0/.test(cache) ||
      /immutable/.test(cache)
    ) {
      helperProblems.push(`${helper}: ${response.status} ${type} ${cache}`);
    }
  }
  check(
    `public helper scripts answer as JavaScript and revalidate (${helperFiles.length})`,
    helperProblems.length === 0,
    helperProblems.join('; '),
  );

  const guestPlans = await fetch(`${base}/plans`);
  const guestPlansHtml = await guestPlans.text();
  const publicCssHref =
    /<link rel="stylesheet" href="(\/public-pages\.css\?v=[a-f0-9]+)" \/>/.exec(guestPlansHtml)?.[1] ?? '';
  const versionedCss = publicCssHref ? await fetch(`${base}${publicCssHref}`) : null;
  const bareCss = await fetch(`${base}/public-pages.css`);
  const versionedCache = versionedCss?.headers.get('cache-control') ?? '';
  const bareCache = bareCss.headers.get('cache-control') ?? '';
  await versionedCss?.arrayBuffer();
  await bareCss.arrayBuffer();
  check(
    'public CSS keeps the long cache only on its exact content version',
    Boolean(publicCssHref) &&
      Boolean(versionedCss) &&
      versionedCss.status === 200 &&
      /immutable/.test(versionedCache) &&
      !/immutable/.test(bareCache) &&
      /max-age=0/.test(bareCache),
    `href ${publicCssHref}, version ${versionedCache}, bare ${bareCache}`,
  );

  const signedPlans = await fetch(`${base}/plans`, { headers: { cookie: outsider } });
  const signedPlansHtml = await signedPlans.text();
  const publicHeaderNames = wanted.filter((name) => guestPlans.headers.get(name));
  const publicCache = guestPlans.headers.get('cache-control') ?? '';
  const privateCache = signedPlans.headers.get('cache-control') ?? '';
  check(
    'public pages keep security headers and split guest from signed-in caches',
    publicHeaderNames.length === wanted.length &&
      /public, max-age=300/.test(publicCache) &&
      /private, no-store/.test(privateCache) &&
      signedPlansHtml.includes('You are on Cove Free.') &&
      !signedPlansHtml.includes('Create a free account') &&
      guestPlansHtml.includes('Skip to content'),
    `headers ${publicHeaderNames.length}/${wanted.length}, guest ${publicCache}, signed ${privateCache}`,
  );

  // A session token must die on sign-out, and an open socket for that session
  // must close too.
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, {
    headers: { Cookie: outsider, Origin: base },
  });
  const wsReady = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2500);
    ws.on('message', (raw) => {
      try {
        if (JSON.parse(String(raw)).type === 'ready') {
          clearTimeout(timer);
          resolve(true);
        }
      } catch {
        /* ignore non-JSON */
      }
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  const wsClose = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(0), 2500);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
  });
  await call('POST', '/api/auth/logout', { cookie: outsider });
  const closeCode = await wsClose;
  const afterLogout = await call('GET', '/api/bootstrap', { cookie: outsider });
  check('a token stops working after sign-out', afterLogout.status === 401, `got ${afterLogout.status}`);
  check('sign-out closes the open socket', wsReady && closeCode === 4401, `ready ${wsReady} close ${closeCode}`);

  // Clean up the three accounts and close their client.
  try {
    const client = await databaseClient(testUrl);
    await client.connect();
    await client.query("DELETE FROM users WHERE username LIKE 'sec_%'");
    await client.end();
  } catch {
    /* cleanup is best effort */
  }
} catch (error) {
  failures += 1;
  console.error('security check error: ' + (error instanceof Error ? error.message : String(error)));
} finally {
  if (server) server.kill();
  if (stub) stub.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await dropDatabase();
}

console.log(failures === 0 ? 'all security checks passed' : failures + ' security check(s) failed');
process.exit(failures === 0 ? 0 : 1);
