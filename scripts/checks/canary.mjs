// Watch the live site from outside, every fifteen minutes.
//
// It checks the pages, the API, a WebSocket handshake (which must be refused
// when signed out), the public media route and the status counters. It does
// not create an account and it does not send a message.
//
//   CANARY_BASE=https://covevoice.com npm run check:canary
import { WebSocket } from 'ws';

const BASE = String(process.env.CANARY_BASE || 'https://covevoice.com').replace(/\/$/, '');
const WS = BASE.replace(/^http/, 'ws') + '/ws';
let failures = 0;

async function check(name, work) {
  try {
    await work();
    console.log(`ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name} — ${error.message}`);
  }
}

async function get(pathname) {
  const response = await fetch(`${BASE}${pathname}`, {
    headers: { 'user-agent': 'Cove-canary/1' },
    signal: AbortSignal.timeout(12_000),
  });
  return response;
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

console.log(failures === 0 ? 'canary passed' : `canary failed: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
