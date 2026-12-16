// Check for servers, roles, invites, kicks and ownership transfer.
// Needs a test deployment with COVE_EMAIL_DEBUG=1, mail off and the
// Cloudflare Turnstile test secret. Set COVE_LIVE_BASE to its address.
const BASE = (process.env.COVE_LIVE_BASE || 'https://covevoice.com').replace(/\/+$/, '');
const PASS = 'live-roles-123';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${String(detail).slice(0, 160)}`);
  }
}

async function call(method, path, { body, who } = {}) {
  const headers = { origin: BASE };
  if (body) headers['content-type'] = 'application/json';
  if (who?.cookie) headers.cookie = who.cookie;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (who) {
    const jar = res.headers.getSetCookie?.() ?? [];
    const session = jar.map((one) => one.split(';')[0]).find((one) => one.startsWith('cove_session='));
    if (session) who.cookie = session;
  }
  return { status: res.status, data };
}

async function make(name) {
  const who = { cookie: '' };
  const config = await call('GET', '/api/config');
  const out = await call('POST', '/api/auth/register', {
    body: {
      username: name,
      displayName: name,
      password: PASS,
      turnstileToken: process.env.COVE_LIVE_TURNSTILE_TOKEN || 'test',
      ...(config.data?.emailSignup ? { email: `${name}@example.test` } : {}),
    },
    who,
  });
  if (out.status !== 200 && out.status !== 201) {
    throw new Error(`register ${name}: ${out.status} ${JSON.stringify(out.data)}`);
  }
  if (out.data?.verify) {
    if (!out.data.debugCode) {
      throw new Error(
        'Email sign-up is on without a debug code. Point COVE_LIVE_BASE at a test deployment with COVE_EMAIL_DEBUG=1, mail off and the Turnstile test keys.',
      );
    }
    const verified = await call('POST', '/api/auth/verify-email', {
      body: { username: name, code: out.data.debugCode },
      who,
    });
    if (verified.status !== 200 || !verified.data?.user) {
      throw new Error(`verify ${name}: ${verified.status} ${JSON.stringify(verified.data)}`);
    }
    return { ...who, id: verified.data.user.id, name };
  }
  return { ...who, id: out.data.user.id, name };
}

const a = await make('role_owner');
const b = await make('role_member');
const c = await make('role_extra');
console.log('accounts', a.name, b.name, c.name);

const created = await call('POST', '/api/guilds', { body: { name: 'Role Test' }, who: a });
const guildId = created.data?.guild?.id;
check('server created', Boolean(guildId), JSON.stringify(created.data));

const invite = await call('POST', `/api/guilds/${guildId}/invite`, { who: a });
const code = invite.data?.code;
check('invite code created', Boolean(code), JSON.stringify(invite.data));

const preview = await call('GET', `/api/invites/${code}`, { who: b });
check('invite preview shows name and size', preview.data?.guild?.name === 'Role Test', JSON.stringify(preview.data));
check('invite preview hides members', !JSON.stringify(preview.data ?? {}).includes('"members"'), JSON.stringify(preview.data));

const joined = await call('POST', `/api/invites/${code}`, { who: b });
check('second account joins by invite', joined.status === 200 || joined.status === 201, JSON.stringify(joined.data));

const rejoin = await call('POST', `/api/invites/${code}`, { who: b });
check('joining twice is harmless', rejoin.status === 200 || rejoin.status === 201, JSON.stringify(rejoin.data));

await call('POST', `/api/invites/${code}`, { who: c });

const bootB = await call('GET', '/api/bootstrap', { who: b });
const roleOf = (boot, id) => boot.data.guilds.find((g) => g.id === guildId)?.members.find((m) => m.id === id)?.role;
check('joiner starts as member', roleOf(bootB, b.id) === 'member', roleOf(bootB, b.id));

const promote = await call('PATCH', `/api/guilds/${guildId}/members/${b.id}`, { body: { role: 'admin' }, who: a });
check('owner promotes to admin', promote.status === 200, JSON.stringify(promote.data));

const channel = await call('POST', `/api/guilds/${guildId}/channels`, {
  body: { name: 'ops', type: 'text' },
  who: b,
});
check('admin can create a channel', channel.status === 200 || channel.status === 201, JSON.stringify(channel.data));

const badPromote = await call('PATCH', `/api/guilds/${guildId}/members/${c.id}`, { body: { role: 'admin' }, who: b });
check('admin cannot promote', badPromote.status === 403, `${badPromote.status} ${JSON.stringify(badPromote.data)}`);

const badTransfer = await call('POST', `/api/guilds/${guildId}/transfer`, { body: { userId: c.id }, who: b });
check('admin cannot transfer ownership', badTransfer.status === 403, `${badTransfer.status}`);

const kickC = await call('DELETE', `/api/guilds/${guildId}/members/${c.id}`, { who: b });
check('admin can remove a member', kickC.status === 200, `${kickC.status} ${JSON.stringify(kickC.data)}`);

const kickOwner = await call('DELETE', `/api/guilds/${guildId}/members/${a.id}`, { who: b });
check('admin cannot remove the owner', kickOwner.status === 400 || kickOwner.status === 403, `${kickOwner.status}`);

const selfPromote = await call('PATCH', `/api/guilds/${guildId}/members/${a.id}`, { body: { role: 'member' }, who: a });
check('owner cannot demote themselves', selfPromote.status === 400, `${selfPromote.status}`);

const transfer = await call('POST', `/api/guilds/${guildId}/transfer`, { body: { userId: b.id }, who: a });
check('owner hands over the server', transfer.status === 200, JSON.stringify(transfer.data));

const bootAfter = await call('GET', '/api/bootstrap', { who: a });
check('old owner is now admin', roleOf(bootAfter, a.id) === 'admin', roleOf(bootAfter, a.id));
const bootB2 = await call('GET', '/api/bootstrap', { who: b });
check('new owner has the owner role', roleOf(bootB2, b.id) === 'owner', roleOf(bootB2, b.id));

const kickAdmin = await call('DELETE', `/api/guilds/${guildId}/members/${a.id}`, { who: b });
check('new owner can remove the old owner', kickAdmin.status === 200, `${kickAdmin.status}`);

const badCode = await call('GET', '/api/invites/nope-nope', { who: b });
check('bad invite code is 404', badCode.status === 404, `${badCode.status}`);

console.log(`\n${pass}/${pass + fail} live role checks passed`);
console.log(JSON.stringify({ ownerSession: b.cookie, guildId, code }));
process.exit(fail ? 1 : 0);
