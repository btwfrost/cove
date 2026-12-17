// Watch the live site from outside, every fifteen minutes.
//
// It checks the pages, the API, a WebSocket handshake (which must be refused
// when signed out), the public media route, the status counters, and that the
// operator routes refuse people who are not the operator. It does not create
// an account, does not send a message and does not change data.
//
//   CANARY_BASE=https://covevoice.com npm run check:canary
//
// Optional checks with a normal account session cookie:
//   CANARY_COOKIE=<cove_session=...> CANARY_VOICE_CHANNEL=<voice channel id> \
//     npm run check:canary
// These check that the operator routes return 403 for a normal account and
// that the account can join and leave a voice channel. The cookie is never
// printed. CANARY_REQUIRE_SIGNED_IN=1 makes both values mandatory; without
// them a local run remains signed out and does not join voice.
import { WebSocket } from 'ws';

const BASE = String(process.env.CANARY_BASE || 'https://covevoice.com').replace(/\/$/, '');
const WS = BASE.replace(/^http/, 'ws') + '/ws';
const COOKIE_INPUT = String(process.env.CANARY_COOKIE ?? '').trim();
const COOKIE = COOKIE_INPUT
  ? COOKIE_INPUT.includes('=')
    ? COOKIE_INPUT
    : `cove_session=${COOKIE_INPUT}`
  : '';
const VOICE_CHANNEL = String(process.env.CANARY_VOICE_CHANNEL ?? '').trim();
const REQUIRE_SIGNED_IN = process.env.CANARY_REQUIRE_SIGNED_IN === '1';
if ((REQUIRE_SIGNED_IN || COOKIE || VOICE_CHANNEL) && (!COOKIE || !VOICE_CHANNEL)) {
  console.error('Set both CANARY_COOKIE and CANARY_VOICE_CHANNEL for the signed-in canary.');
  process.exit(1);
}
let baseUrl;
try { baseUrl = new URL(BASE); } catch {
  console.error('CANARY_BASE must be a valid HTTP(S) URL.');
  process.exit(1);
}
if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash || !['http:', 'https:'].includes(baseUrl.protocol)) {
  console.error('CANARY_BASE must be an HTTP(S) URL without credentials.');
  process.exit(1);
}
const ADMIN_ROUTES = ['/api/admin/users', '/api/admin/servers', '/api/admin/audit'];
let failures = 0;

async function check(name, work) {
  try {
    await work();
    console.log(`ok  ${name}`);
  } catch (error) {
    failures += 1;
    let message = String(error?.message ?? 'check failed');
    for (const secret of [COOKIE_INPUT, COOKIE]) {
      if (secret) message = message.split(secret).join('[redacted]');
    }
    console.log(`FAIL ${name} — ${message}`);
  }
}

function skip(name, why) {
  console.log(`skip ${name} (${why})`);
}

async function get(pathname, { cookie } = {}) {
  const headers = { 'user-agent': 'Cove-canary/1' };
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${BASE}${pathname}`, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(12_000),
  });
  return response;
}

async function refuse(response, allowed, name) {
  const status = response.status;
  await response.body?.cancel().catch(() => undefined);
  if (!allowed.includes(status)) throw new Error(`${name} answered ${status}`);
}

await check('the home page answers', async () => {
  const response = await get('/');
  if (!response.ok) throw new Error(String(response.status));
  const text = await response.text();
  if (!text.includes('Cove')) throw new Error('the page does not name Cove');
});

await check('the app config answers', async () => {
  const response = await get('/api/config');
  if (!response.ok) throw new Error(String(response.status));
  const body = await response.json();
  if (typeof body !== 'object' || body === null) throw new Error('no JSON');
});

await check('the status page answers with its counters', async () => {
  const response = await get('/api/status');
  if (!response.ok) throw new Error(String(response.status));
  const body = await response.json();
  if (!body.socket || typeof body.socket.connections !== 'number') {
    throw new Error('socket connections missing');
  }
  if (typeof body.socket.slowDownCloses !== 'number') {
    throw new Error('slow-down counter missing');
  }
  if (typeof body.voiceRooms !== 'number') throw new Error('voice room count missing');
  if (!body.voice ||
      typeof body.voice.localSeats !== 'number' ||
      typeof body.voice.evictions !== 'number' ||
      typeof body.voice.peerErrors !== 'number' ||
      typeof body.voice.duplicateEvents !== 'number') {
    throw new Error('voice health counters missing');
  }
  if (body.voice.drift?.state === 'drift') {
    throw new Error(`voice drift reports ${Number(body.voice.drift.staleSeats) || 0} stale seat(s)`);
  }
});

await check('an unknown picture is a 404, not a server error', async () => {
  const response = await get('/api/media/00000000-0000-4000-8000-000000000000');
  if (response.status !== 404) throw new Error(String(response.status));
});

await check('the GIF preview route still asks for a session', async () => {
  const response = await get('/api/gifs/preview?url=https%3A%2F%2Fmedia.giphy.com%2Fmedia%2Ftest%2Fgiphy.gif');
  if (![401, 403].includes(response.status)) throw new Error(String(response.status));
});

await check('a signed-out socket is refused cleanly', async () => {
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(WS, {
      headers: { Origin: BASE, 'user-agent': 'Cove-canary/1' },
      handshakeTimeout: 12_000,
    });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('no close within 12 s'));
    }, 12_000);
    socket.on('close', (code) => {
      clearTimeout(timer);
      if (code === 4401) resolve();
      else reject(new Error(`closed with ${code}`));
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
});

for (const route of ADMIN_ROUTES) {
  await check(`signed-out request to ${route} is refused`, async () => {
    const response = await get(route);
    await refuse(response, [401, 403], 'operator route');
  });
}

let signedInUserId = null;
if (COOKIE) {
  await check('the dedicated canary session is valid', async () => {
    const response = await get('/api/me', { cookie: COOKIE });
    if (response.status !== 200) throw new Error(`session answered ${response.status}`);
    const body = await response.json();
    if (!body?.user?.id) throw new Error('session has no user');
    signedInUserId = body.user.id;
  });
  for (const route of ADMIN_ROUTES) {
    await check(`a normal account is refused at ${route}`, async () => {
      const response = await get(route, { cookie: COOKIE });
      await refuse(response, [403], 'operator route for a normal account');
    });
  }
} else {
  skip('signed-in operator route refusal', 'CANARY_COOKIE is not set');
}

function checkVoiceJoinLeave(cookie, channelId, userId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stage = 'connecting';
    let socket = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          socket?.terminate();
        } catch {
          /* already gone */
        }
        reject(error);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      finish(new Error(`timed out while ${stage}`));
    }, 15_000);
    try {
      socket = new WebSocket(WS, {
        headers: { Origin: BASE, cookie, 'user-agent': 'Cove-canary/1' },
        handshakeTimeout: 12_000,
      });
    } catch {
      finish(new Error('could not open the socket'));
      return;
    }
    socket.on('open', () => {
      stage = 'waiting for ready';
    });
    socket.on('error', () => {
      finish(new Error(`socket error while ${stage}`));
    });
    socket.on('close', (code) => {
      if (settled) return;
      if (stage === 'closing' && [1000, 1005].includes(code)) {
        finish();
      } else {
        finish(new Error(`socket closed with ${code} while ${stage}`));
      }
    });
    socket.on('message', (raw) => {
      if (settled) return;
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message?.type === 'ready' && (stage === 'connecting' || stage === 'waiting for ready')) {
        stage = 'joining voice';
        socket.send(JSON.stringify({ type: 'voice:join', channelId }));
        return;
      }
      if (message?.type === 'voice:error' && stage === 'joining voice') {
        finish(new Error('voice join refused'));
        return;
      }
      if (message?.type === 'voice:joined' && message.channelId === channelId && stage === 'joining voice') {
        stage = 'leaving voice';
        socket.send(JSON.stringify({ type: 'voice:leave', channelId }));
        return;
      }
      if (message?.type === 'voice:leave' && message.channelId === channelId && message.userId === userId && stage === 'leaving voice') {
        stage = 'closing';
        try {
          socket.close(1000);
        } catch {
          finish();
        }
      }
    });
  });
}

if (COOKIE && VOICE_CHANNEL) {
  await check('a signed-in account can join and leave voice', async () => {
    if (!signedInUserId) throw new Error('the canary session is not valid');
    await checkVoiceJoinLeave(COOKIE, VOICE_CHANNEL, signedInUserId);
  });
} else {
  skip(
    'signed-in voice join and leave',
    !COOKIE ? 'CANARY_COOKIE is not set' : 'CANARY_VOICE_CHANNEL is not set',
  );
}

console.log(failures === 0 ? 'canary passed' : `canary failed: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
