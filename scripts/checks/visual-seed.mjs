// Creates two accounts, makes them friends and opens a DM thread.
// Needs the Cloudflare Turnstile test secret on the server for two minutes.
import dns from 'node:dns';

dns.setServers(['1.1.1.1', '8.8.8.8']);

const BASE = 'https://covevoice.com';
const PASS = 'visual-check-123';

async function call(method, path, { body, cookie } = {}) {
  const headers = { origin: BASE };
  if (body) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  const setCookie = res.headers.getSetCookie?.() ?? [];
  const session = setCookie.map((one) => one.split(';')[0]).find((one) => one.startsWith('cove_session='));
  return { status: res.status, data, session };
}

async function make(username, displayName) {
  const out = await call('POST', '/api/auth/register', {
    body: { username, displayName, password: PASS, turnstileToken: 'test' },
  });
  if (out.status !== 201 && out.status !== 200) {
    throw new Error(`register ${username}: ${out.status} ${JSON.stringify(out.data)}`);
  }
  return { id: out.data.user.id, session: out.session };
}

const a = await make('shot_a', 'Ada Tide');
const b = await make('shot_b', 'Ben Reef');
console.log('accounts', a.id, b.id);

await call('POST', '/api/friends/request', { body: { username: 'shot_b' }, cookie: a.session });
await call('POST', '/api/friends/accept', { body: { userId: a.id }, cookie: b.session });
const dm = await call('POST', '/api/dms', { body: { userId: b.id }, cookie: a.session });
const dmId = dm.data.dm.id;
await call('POST', `/api/dms/${dmId}/messages`, { body: { content: 'hey, can you hear me on voice tonight?' }, cookie: b.session });
await call('POST', `/api/dms/${dmId}/messages`, { body: { content: 'yes — 8pm in the lounge?' }, cookie: a.session });
await call('POST', '/api/me', { body: { bio: 'Sailing, synths and slow mornings.', accent: '#7c9cff' }, cookie: a.session, method: 'PATCH' });

// A guild with an invited friend and a few messages, so the screens are not empty.
let guildId = null;
let channelId = null;
try {
  const guild = await call('POST', '/api/guilds', { body: { name: 'Tide Pool', iconColor: '#3ee0bb' }, cookie: a.session });
  guildId = guild.data?.guild?.id ?? null;
  const channel = guild.data?.guild?.channels?.find((c) => c.type === 'text');
  channelId = channel?.id ?? null;
  const invite = await call('POST', `/api/guilds/${guildId}/invite`, { cookie: a.session });
  if (invite.data?.code) {
    await call('POST', `/api/invites/${invite.data.code}`, { cookie: b.session });
  } else {
    console.log('invite skipped:', JSON.stringify(invite.data));
  }
  for (const line of [
    'morning — new voice lounge is up',
    'who is around for a call later?',
    'I can do 8pm',
  ]) {
    if (channelId) {
      await call('POST', `/api/channels/${channelId}/messages`, { body: { content: line }, cookie: a.session });
    }
  }
} catch (error) {
  console.log('guild setup skipped:', error.message);
}

const member = await call('PATCH', `/api/guilds/${guildId}/members/${b.id}`, {
  body: { role: 'admin' },
  cookie: a.session,
});
console.log('promote:', member.status);

console.log(JSON.stringify({ a, b, dmId, guildId, channelId }, null, 2));
