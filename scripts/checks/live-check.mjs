// Live end-to-end check. Defaults to https://covevoice.com.
//
// On the live site a new sign-up needs a real Cloudflare Turnstile solve and an
// emailed code, so this script signs in with two throwaway session cookies:
//
//   COVE_LIVE_COOKIE_A=... COVE_LIVE_COOKIE_B=... npm run check:live
//
// Add COVE_LIVE_PASSWORD for account A to also check two-factor setup and
// turn-off. COVE_LIVE_TURNSTILE_TOKEN lets the script check password login on
// a test deployment. Without the cookies, the script makes fresh accounts on
// a test deployment that has COVE_EMAIL_DEBUG=1 and the Turnstile test secret.
import { createHmac } from 'node:crypto';
import dns from 'node:dns';

dns.setServers(['1.1.1.1', '8.8.8.8']);

const BASE = (process.env.COVE_LIVE_BASE || 'https://covevoice.com').replace(/\/+$/, '');
const stamp = Date.now().toString(36).slice(-5);

function cookieHeader(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  return value.includes('=') ? value : `cove_session=${value}`;
}

const cookieA = cookieHeader(process.env.COVE_LIVE_COOKIE_A);
const cookieB = cookieHeader(process.env.COVE_LIVE_COOKIE_B);
const useCookies = Boolean(cookieA || cookieB);
if (useCookies && !(cookieA && cookieB)) {
  console.error('Set both COVE_LIVE_COOKIE_A and COVE_LIVE_COOKIE_B, or neither.');
  process.exit(2);
}

const password = process.env.COVE_LIVE_PASSWORD || 'cove-live-test-123';
const turnstileToken = process.env.COVE_LIVE_TURNSTILE_TOKEN || 'test-token';
// On a real live target a Turnstile token cannot be pre-made for API login.
const apiLoginToken =
  process.env.COVE_LIVE_TURNSTILE_TOKEN || (useCookies ? '' : 'test-token');

const A = {
  user: useCookies ? '' : `livetest_a_${stamp}`,
  pass: password,
  cookie: cookieA,
};
const B = {
  user: useCookies ? '' : `livetest_b_${stamp}`,
  pass: process.env.COVE_LIVE_PASSWORD_B || password,
  cookie: cookieB,
};

let pass = 0;
let fail = 0;
let skip = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}
function skipped(name, why) {
  skip += 1;
  console.log(`skip ${name} (${why})`);
}

const setupHelp = `Live sign-up needs a real bot check and an emailed code, so this script
cannot create accounts on the live site. Create two throwaway accounts in a
browser, copy their cove_session cookie values, and run:

  COVE_LIVE_COOKIE_A=<cookie> COVE_LIVE_COOKIE_B=<cookie> COVE_LIVE_PASSWORD=<account A password> npm run check:live

Or point COVE_LIVE_BASE at a test deployment with COVE_EMAIL_DEBUG=1 and the
Turnstile test keys.`;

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
  const code =
    (((mac[offset] & 0x7f) << 24) |
      (mac[offset + 1] << 16) |
      (mac[offset + 2] << 8) |
      mac[offset + 3]) %
    1e6;
  return String(code).padStart(6, '0');
}

async function registerAccount(account, displayName, emailSignup) {
  const body = {
    username: account.user,
    displayName,
    password: account.pass,
    turnstileToken,
  };
  if (emailSignup) body.email = `${account.user}@example.test`;
  const res = await call('POST', '/api/auth/register', { body, who: account });
  if (res.status !== 200 && res.status !== 201) return res;
  if (!res.data?.verify) return res;
  if (!res.data.debugCode) return { ...res, needsInbox: true };
  const verified = await call('POST', '/api/auth/verify-email', {
    body: { username: account.user, code: res.data.debugCode },
    who: account,
  });
  return { ...verified, verifiedEmail: true };
}

console.log(`live check: ${BASE} (${useCookies ? 'session cookies' : 'fresh test accounts'})\n`);

const config = await call('GET', '/api/config');
const emailSignup = Boolean(config.data?.emailSignup);

// 1. The bot gate and the account setup
const noToken = await call('POST', '/api/auth/register', {
  body: { username: `x_${stamp}`, password: 'cove-live-test-123' },
});
check(
  'sign-up refused without a bot token',
  noToken.status === 400 || noToken.status === 403,
  JSON.stringify(noToken.data),
);

let regA = null;
let regB = null;
let idA = null;
let idB = null;
let originalProfile = { bio: null, accent: null };

if (useCookies) {
  const bootA = await call('GET', '/api/bootstrap?messages=0', { who: A });
  const bootB = await call('GET', '/api/bootstrap?messages=0', { who: B });
  check('session cookie A signs in', bootA.status === 200 && Boolean(bootA.data?.user), `${bootA.status} ${JSON.stringify(bootA.data)}`);
  check('session cookie B signs in', bootB.status === 200 && Boolean(bootB.data?.user), `${bootB.status} ${JSON.stringify(bootB.data)}`);
  if (bootA.status !== 200 || !bootA.data?.user || bootB.status !== 200 || !bootB.data?.user) {
    console.error(`\n${setupHelp}`);
    process.exit(1);
  }
  A.user = bootA.data.user.username;
  B.user = bootB.data.user.username;
  idA = bootA.data.user.id;
  idB = bootB.data.user.id;
  originalProfile = { bio: bootA.data.user.bio ?? null, accent: bootA.data.user.accent ?? null };
} else {
  regA = await registerAccount(A, 'Live A', emailSignup);
  if (regA.needsInbox) {
    console.log('FAIL sign-up works (account A) needs an emailed code');
    console.error(`\n${setupHelp}`);
    process.exit(1);
  }
  check('sign-up works (account A)', regA.status === 200 || regA.status === 201, JSON.stringify(regA.data));
  check('sign-up sets a session cookie', A.cookie.includes('cove_session'), A.cookie);
  if (regA.verifiedEmail) check('email code confirms the account', Boolean(regA.data?.user), JSON.stringify(regA.data));
  if (regA.status !== 200 && regA.status !== 201) {
    console.error(`\n${setupHelp}`);
    process.exit(1);
  }
  regB = await registerAccount(B, 'Live B', emailSignup);
  if (regB.needsInbox) {
    console.log('FAIL sign-up works (account B) needs an emailed code');
    console.error(`\n${setupHelp}`);
    process.exit(1);
  }
  check('sign-up works (account B)', regB.status === 200 || regB.status === 201, JSON.stringify(regB.data));
  if (regB.verifiedEmail) check('email code confirms account B', Boolean(regB.data?.user), JSON.stringify(regB.data));
  if (regB.status !== 200 && regB.status !== 201) {
    console.error(`\n${setupHelp}`);
    process.exit(1);
  }
  idA = regA.data?.user?.id;
  idB = regB.data?.user?.id;
  originalProfile = { bio: regA.data?.user?.bio ?? null, accent: regA.data?.user?.accent ?? null };
}

const bootReady = await call('GET', '/api/bootstrap?messages=0', { who: A });
if (!idA) idA = bootReady.data?.user?.id;
if (!idB) idB = (await call('GET', '/api/bootstrap?messages=0', { who: B })).data?.user?.id;
const guilds = bootReady.data?.guilds ?? [];
let guild = guilds.find((entry) => entry.role === 'owner') ?? guilds.find((entry) => entry.role === 'admin') ?? guilds[0];
if (!guild) {
  const made = await call('POST', '/api/guilds', { body: { name: `Live check ${stamp}` }, who: A });
  check('a test server is created', made.status === 200 || made.status === 201, JSON.stringify(made.data));
  guild = made.data?.guild;
}
const textChannel = guild?.channels?.find((channel) => channel.type === 'text');
const voiceChannel = guild?.channels?.find((channel) => channel.type === 'voice');
check('account A has a server with a text channel', Boolean(guild?.id && textChannel?.id), JSON.stringify(guild));

// 2. First load, deep link and access before a read
if (guild && textChannel) {
  const bootPage = await call('GET', `/api/bootstrap?channel=${textChannel.id}`, { who: A });
  const channelPage = await call('GET', `/api/channels/${textChannel.id}/messages`, { who: A });
  const initial = bootPage.data?.initialMessages;
  const initialIds = (initial?.messages ?? []).map((message) => message.id).join(',');
  const pageIds = (channelPage.data?.messages ?? []).map((message) => message.id).join(',');
  check(
    'first load brings the channel page',
    bootPage.status === 200 && initial?.channelId === textChannel.id && initialIds === pageIds,
    JSON.stringify({ channel: initial?.channelId, expected: textChannel.id, initialIds, pageIds }),
  );
  const bootSmall = await call('GET', '/api/bootstrap?messages=0', { who: A });
  check('messages=0 skips the channel page', bootSmall.status === 200 && !bootSmall.data?.initialMessages, JSON.stringify(bootSmall.data?.initialMessages ?? null));
  if (voiceChannel) {
    const bootVoice = await call('GET', `/api/bootstrap?channel=${voiceChannel.id}`, { who: A });
    check('a voice-channel link sends no message page', bootVoice.status === 200 && !bootVoice.data?.initialMessages, JSON.stringify(bootVoice.data?.initialMessages ?? null));
  }

  const readBeforeJoin = await call('GET', `/api/channels/${textChannel.id}/messages`, { who: B });
  check('a non-member cannot read a channel', readBeforeJoin.status === 404 || readBeforeJoin.status === 403, `${readBeforeJoin.status} ${JSON.stringify(readBeforeJoin.data)}`);
  const writeBeforeJoin = await call('POST', `/api/channels/${textChannel.id}/messages`, {
    body: { content: 'should not land' },
    who: B,
  });
  check('a non-member cannot post in a channel', writeBeforeJoin.status === 404 || writeBeforeJoin.status === 403, `${writeBeforeJoin.status} ${JSON.stringify(writeBeforeJoin.data)}`);
}

// 3. Server invite and channel chat
if (guild && textChannel) {
  const invite = await call('POST', `/api/guilds/${guild.id}/invite`, { body: {}, who: A });
  check('server invite code is ready', Boolean(invite.data?.code), JSON.stringify(invite.data));
  if (invite.data?.code) {
    const joined = await call('POST', `/api/invites/${invite.data.code}`, { body: {}, who: B });
    check('B joins with the invite code', joined.status === 200, JSON.stringify(joined.data));
  }
  const channelMarker = `live channel message ${stamp}`;
  const posted = await call('POST', `/api/channels/${textChannel.id}/messages`, {
    body: { content: channelMarker },
    who: A,
  });
  check('A sends a channel message', posted.status === 200 || posted.status === 201, JSON.stringify(posted.data));
  const seenByB = await call('GET', `/api/channels/${textChannel.id}/messages`, { who: B });
  check('B reads the channel message', (seenByB.data?.messages ?? []).some((message) => message.content === channelMarker), JSON.stringify(seenByB.data));
  const replyMarker = `live channel reply ${stamp}`;
  const replied = await call('POST', `/api/channels/${textChannel.id}/messages`, {
    body: { content: replyMarker },
    who: B,
  });
  check('B posts in the channel', replied.status === 200 || replied.status === 201, JSON.stringify(replied.data));
  const seenByA = await call('GET', `/api/channels/${textChannel.id}/messages`, { who: A });
  check('A reads the reply', (seenByA.data?.messages ?? []).some((message) => message.content === replyMarker), JSON.stringify(seenByA.data));
  const channelRead = await call('POST', `/api/channels/${textChannel.id}/read`, { body: { at: Date.now() }, who: B });
  check('channel read marker saves', channelRead.status === 200, JSON.stringify(channelRead.data));
}

// 4. Friends and direct messages
const beforeFriend = await call('POST', '/api/dms', { body: { userId: idB }, who: A });
check('DM refused before friendship', beforeFriend.status === 403, `${beforeFriend.status} ${JSON.stringify(beforeFriend.data)}`);
const search = await call('GET', `/api/users/search?q=${encodeURIComponent(B.user)}`, { who: A });
check('user search finds the other account', (search.data?.users ?? []).some((u) => u.id === idB), JSON.stringify(search.data));
const friendRequest = await call('POST', '/api/friends/request', { body: { username: B.user }, who: A });
check('friend request sent', friendRequest.status === 200 || friendRequest.status === 201, JSON.stringify(friendRequest.data));
const incoming = await call('GET', '/api/friends', { who: B });
check('friend request is visible to B', (incoming.data?.incoming ?? []).some((row) => row.user.id === idA), JSON.stringify(incoming.data));
const accept = await call('POST', '/api/friends/accept', { body: { userId: idA }, who: B });
check('friend request accepted', accept.status === 200, JSON.stringify(accept.data));
const friendsA = await call('GET', '/api/friends', { who: A });
check('A sees B as a friend', (friendsA.data?.friends ?? []).some((u) => u.id === idB), JSON.stringify(friendsA.data));

const open = await call('POST', '/api/dms', { body: { userId: idB }, who: A });
check('DM thread opens between friends', open.status === 200 || open.status === 201, JSON.stringify(open.data));
const dmId = open.data?.dm?.id;
if (dmId) {
  const dmMarker = `hello from the live check ${stamp}`;
  const sent = await call('POST', `/api/dms/${dmId}/messages`, { body: { content: dmMarker }, who: A });
  check('DM message sends', sent.status === 200 || sent.status === 201, JSON.stringify(sent.data));
  const inbox = await call('GET', '/api/dms', { who: B });
  check('B sees the conversation with unread count', (inbox.data?.dms ?? []).some((row) => row.dm.id === dmId && row.unread >= 1), JSON.stringify(inbox.data));
  const thread = await call('GET', `/api/dms/${dmId}/messages`, { who: B });
  check('B reads the DM', (thread.data?.messages ?? []).some((m) => m.content === dmMarker), JSON.stringify(thread.data));
  const read = await call('POST', `/api/dms/${dmId}/read`, { body: { at: Date.now() }, who: B });
  check('DM read marker saves', read.status === 200, JSON.stringify(read.data));
  const afterRead = await call('GET', '/api/dms', { who: B });
  check('unread count clears after reading', (afterRead.data?.dms ?? []).some((row) => row.dm.id === dmId && row.unread === 0), JSON.stringify(afterRead.data));
  const dmReply = `live DM reply ${stamp}`;
  const replied = await call('POST', `/api/dms/${dmId}/messages`, { body: { content: dmReply }, who: B });
  check('B replies in the DM', replied.status === 200 || replied.status === 201, JSON.stringify(replied.data));
  const threadA = await call('GET', `/api/dms/${dmId}/messages`, { who: A });
  check('A reads the DM reply', (threadA.data?.messages ?? []).some((m) => m.content === dmReply), JSON.stringify(threadA.data));
} else {
  check('DM message checks ran', false, JSON.stringify(open.data));
}

// 5. Password login and CSRF
if (apiLoginToken) {
  const badLogin = await call('POST', '/api/auth/login', {
    body: { username: A.user, password: 'nope-nope-nope', turnstileToken: apiLoginToken },
  });
  check('wrong password refused', badLogin.status === 401 || badLogin.status === 400, JSON.stringify(badLogin.data));
} else {
  skipped('wrong password login', 'live Turnstile needs a browser');
}
const crossSite = await fetch(BASE + '/api/me', {
  method: 'PATCH',
  headers: { origin: 'https://evil.example', cookie: A.cookie, 'content-type': 'application/json' },
  body: JSON.stringify({ bio: 'cross-site write' }),
});
check('cross-site write refused', crossSite.status === 403, String(crossSite.status));
const noSession = await call('GET', '/api/bootstrap?messages=0');
check('bootstrap without a session is refused', noSession.status === 401, `${noSession.status} ${JSON.stringify(noSession.data)}`);

// 6. Two-factor
let sessionA = A;
const passwordA = process.env.COVE_LIVE_PASSWORD || (useCookies ? '' : A.pass);
if (passwordA) {
  const before = await call('GET', '/api/bootstrap?messages=0', { who: A });
  if (before.data?.user?.twoFactorEnabled) {
    skipped('two-factor checks', 'account A already has two-factor on');
  } else {
    const setup = await call('POST', '/api/2fa/setup', { body: { password: passwordA }, who: A });
    check('2FA setup returns a secret', Boolean(setup.data?.secret), JSON.stringify(setup.data));
    check('2FA setup returns recovery codes', (setup.data?.recoveryCodes ?? []).length >= 8, String(setup.data?.recoveryCodes?.length));
    const secret = setup.data?.secret ?? 'AAAA';
    const enable = await call('POST', '/api/2fa/enable', { body: { code: totp(secret) }, who: A });
    const on = await call('GET', '/api/bootstrap?messages=0', { who: A });
    check('2FA turns on with a valid code', enable.status === 200 && on.data?.user?.twoFactorEnabled === true, JSON.stringify(enable.data));

    if (apiLoginToken) {
      const A2 = { user: A.user, pass: passwordA, cookie: '' };
      const login2fa = await call('POST', '/api/auth/login', {
        body: { username: A.user, password: passwordA, turnstileToken: apiLoginToken },
        who: A2,
      });
      check('login asks for the code instead of a cookie', login2fa.data?.twoFactor === true && !A2.cookie, JSON.stringify(login2fa.data));
      const finish = await call('POST', '/api/auth/2fa', {
        body: { challenge: login2fa.data?.challenge, code: totp(secret) },
        who: A2,
      });
      check('code completes the login', finish.status === 200 && A2.cookie.includes('cove_session'), JSON.stringify(finish.data));
      if (A2.cookie.includes('cove_session')) sessionA = A2;
    } else {
      skipped('login asks for the code instead of a cookie', 'live Turnstile needs a browser');
      skipped('code completes the login', 'live Turnstile needs a browser');
    }

    const disable = await call('POST', '/api/2fa/disable', {
      body: { password: passwordA, code: totp(secret) },
      who: A,
    });
    const off = await call('GET', '/api/bootstrap?messages=0', { who: A });
    check('2FA turns off again', disable.status === 200 && off.data?.user?.twoFactorEnabled === false, JSON.stringify(disable.data));
  }
} else {
  skipped('2FA setup, login challenge and turn-off', 'set COVE_LIVE_PASSWORD for throwaway account A');
}

// 7. Customisation, restored afterwards
const tune = await call('PATCH', '/api/me', { body: { bio: 'live bio', accent: '#ff7a8a' }, who: sessionA });
check('bio and accent save', tune.status === 200 && tune.data?.user?.bio === 'live bio', JSON.stringify(tune.data));
await call('PATCH', '/api/me', {
  body: { bio: originalProfile.bio ?? '', ...(originalProfile.accent ? { accent: originalProfile.accent } : {}) },
  who: sessionA,
});

// 8. Security headers on the live origin
const page = await fetch(BASE + '/', { redirect: 'manual' });
if (BASE.startsWith('https://')) {
  check('HSTS on the live site', page.headers.get('strict-transport-security')?.includes('max-age=31536000'));
} else {
  skipped('HSTS on the live site', 'plain HTTP test target');
}
check('CSP on the live site', (page.headers.get('content-security-policy') ?? '').includes("default-src 'self'"));
check('frame denial on the live site', page.headers.get('x-frame-options') === 'DENY');

console.log(`\n${pass}/${pass + fail} live checks passed${skip ? `, ${skip} skipped` : ''}`);
if (useCookies) {
  console.log('mode: throwaway session cookies');
} else {
  console.log(`accounts: ${A.user} / ${B.user} (delete them when done)`);
}
process.exit(fail ? 1 : 0);
