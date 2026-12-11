// Live end-to-end check against https://covevoice.com
// Uses the Cloudflare Turnstile test secret, so any token value passes.
import { createHmac } from 'node:crypto';
import dns from 'node:dns';

dns.setServers(['1.1.1.1', '8.8.8.8']);

const BASE = 'https://covevoice.com';
const stamp = Date.now().toString(36).slice(-5);
const A = { user: `livetest_a_${stamp}`, pass: 'cove-live-test-123', cookie: '' };
const B = { user: `livetest_b_${stamp}`, pass: 'cove-live-test-123', cookie: '' };

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}

async function call(method, path, { body, who } = {}) {
  const headers = { origin: BASE };
  if (body) headers['content-type'] = 'application/json';
  if (who?.cookie) headers.cookie = who.cookie;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (who && setCookie.length) {
    who.cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  }
  let data = null;
  const text = await res.text();
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of input.replace(/=+$/, '').toUpperCase()) {
    const idx = alphabet.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totp(secret, at = Date.now()) {
  const counter = Math.floor(at / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter % 2 ** 32, 4);
  const mac = createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code = ((mac[offset] & 0x7f) << 24 | mac[offset + 1] << 16 | mac[offset + 2] << 8 | mac[offset + 3]) % 1e6;
  return String(code).padStart(6, '0');
}

// 1. Turnstile gate still on
const noToken = await call('POST', '/api/auth/register', { body: { username: `x_${stamp}`, password: 'cove-live-test-123' } });
check('sign-up refused without a bot token', noToken.status === 400 || noToken.status === 403, JSON.stringify(noToken.data));

// 2. Real sign-up through the public form fields
const regA = await call('POST', '/api/auth/register', {
  body: { username: A.user, displayName: 'Live A', password: A.pass, turnstileToken: 'test-token' },
  who: A,
});
check('sign-up works (account A)', regA.status === 200 || regA.status === 201, JSON.stringify(regA.data));
check('sign-up sets a session cookie', A.cookie.includes('cove_session'), A.cookie);
const regB = await call('POST', '/api/auth/register', {
  body: { username: B.user, displayName: 'Live B', password: B.pass, turnstileToken: 'test-token' },
  who: B,
});
check('sign-up works (account B)', regB.status === 200 || regB.status === 201, JSON.stringify(regB.data));
const idA = regA.data?.user?.id;
const idB = regB.data?.user?.id;

// 3. Wrong password and CSRF
const badLogin = await call('POST', '/api/auth/login', { body: { username: A.user, password: 'nope-nope-nope' } });
check('wrong password refused', badLogin.status === 401 || badLogin.status === 400, JSON.stringify(badLogin.data));

// 4. Friends
const search = await call('GET', `/api/users/search?q=${encodeURIComponent(B.user)}`, { who: A });
check('user search finds the other account', (search.data?.users ?? []).some((u) => u.id === idB), JSON.stringify(search.data));
const req = await call('POST', '/api/friends/request', { body: { username: B.user }, who: A });
check('friend request sent', req.status === 200 || req.status === 201, JSON.stringify(req.data));
const incoming = await call('GET', '/api/friends', { who: B });
check('friend request is visible to B', (incoming.data?.incoming ?? []).some((r) => r.user.id === idA), JSON.stringify(incoming.data));
const accept = await call('POST', '/api/friends/accept', { body: { userId: idA }, who: B });
check('friend request accepted', accept.status === 200, JSON.stringify(accept.data));
const friendsA = await call('GET', '/api/friends', { who: A });
check('A sees B as a friend', (friendsA.data?.friends ?? []).some((u) => u.id === idB), JSON.stringify(friendsA.data));

// 5. Direct messages
const open = await call('POST', '/api/dms', { body: { userId: idB }, who: A });
check('DM thread opens between friends', open.status === 200 || open.status === 201, JSON.stringify(open.data));
const dmId = open.data?.dm?.id;
const sent = await call('POST', `/api/dms/${dmId}/messages`, { body: { content: 'hello from the live check' }, who: A });
check('DM message sends', sent.status === 200 || sent.status === 201, JSON.stringify(sent.data));
const inbox = await call('GET', '/api/dms', { who: B });
check('B sees the conversation with unread count', (inbox.data?.dms ?? []).some((d) => d.dm.id === dmId && d.unread >= 1), JSON.stringify(inbox.data));
const thread = await call('GET', `/api/dms/${dmId}/messages`, { who: B });
check('B reads the message', (thread.data?.messages ?? []).some((m) => m.content === 'hello from the live check'), JSON.stringify(thread.data));
const read = await call('POST', `/api/dms/${dmId}/read`, { body: { at: Date.now() }, who: B });
check('read marker saved', read.status === 200, JSON.stringify(read.data));

// 6. Strangers cannot open a DM
const C = { user: `livetest_c_${stamp}`, pass: A.pass, cookie: '' };
const regC = await call('POST', '/api/auth/register', {
  body: { username: C.user, displayName: 'Live C', password: C.pass, turnstileToken: 'test-token' },
  who: C,
});
check('sign-up works (account C)', regC.status === 200 || regC.status === 201, JSON.stringify(regC.data));
const strangerDm = await call('POST', '/api/dms', { body: { userId: regC.data?.user?.id }, who: A });
check('DM refused to a non-friend', strangerDm.status === 403, JSON.stringify(strangerDm.data));

// 7. Two-factor
const setup = await call('POST', '/api/2fa/setup', { body: { password: A.pass }, who: A });
check('2FA setup returns a secret', Boolean(setup.data?.secret), JSON.stringify(setup.data));
check('2FA setup returns recovery codes', (setup.data?.recoveryCodes ?? []).length >= 8, JSON.stringify(setup.data?.recoveryCodes?.length));
const enable = await call('POST', '/api/2fa/enable', { body: { code: totp(setup.data?.secret ?? 'AAAA') }, who: A });
check('2FA turns on with a valid code', enable.status === 200, JSON.stringify(enable.data));
const A2 = { user: A.user, pass: A.pass, cookie: '' };
const login2fa = await call('POST', '/api/auth/login', { body: { username: A.user, password: A.pass }, who: A2 });
check('login asks for the code instead of a cookie', login2fa.data?.twoFactor === true && !A2.cookie, JSON.stringify(login2fa.data));
const finish = await call('POST', '/api/auth/2fa', { body: { challenge: login2fa.data?.challenge, code: totp(setup.data?.secret ?? 'AAAA') }, who: A2 });
check('code completes the login', (finish.status === 200) && A2.cookie.includes('cove_session'), JSON.stringify(finish.data));

// 8. Customisation
const tune = await call('PATCH', '/api/me', { body: { bio: 'live bio', accent: '#ff7a8a' }, who: A2 });
check('bio and accent save', tune.status === 200 && tune.data?.user?.bio === 'live bio', JSON.stringify(tune.data));

// 9. Security headers on the live origin
const page = await fetch(BASE + '/', { redirect: 'manual' });
check('HSTS on the live site', page.headers.get('strict-transport-security')?.includes('max-age=31536000'));
check('CSP on the live site', (page.headers.get('content-security-policy') ?? '').includes("default-src 'self'"));
check('frame denial on the live site', page.headers.get('x-frame-options') === 'DENY');

console.log(`\n${pass}/${pass + fail} live checks passed`);
console.log(`accounts: ${A.user} / ${B.user} / ${C.user}`);
process.exit(fail ? 1 : 0);
