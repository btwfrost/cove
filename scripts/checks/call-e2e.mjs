// A real direct call between two browsers, with a camera and a shared screen.
//
// It starts nothing itself: point CALL_BASE at a running server (the CI job
// starts one on a throwaway database first). The camera is Chrome's fake
// device; getDisplayMedia is replaced with a moving canvas so the screen share
// works in headless browsers and sends real frames.
//
// What it proves: a call connects, the other side receives the camera and the
// screen, and turning the camera off keeps the screen and the call alive.
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const BASE = String(process.env.CALL_BASE || 'http://127.0.0.1:8787').replace(/\/$/, '');
const STAMP = Date.now().toString(36);
const PASSWORD = 'Cove-call-test-2026';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = path.join(os.tmpdir(), 'cove-call-e2e');
await mkdir(results, { recursive: true });
let failures = 0;

function note(ok, label, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function until(fn, timeout, step = 500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(step);
  }
  return false;
}

async function api(context, method, pathname, data) {
  const response = await context.request.fetch(`${BASE}${pathname}`, {
    method,
    data,
    failOnStatusCode: false,
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status(), body };
}

async function makeAccount(browser, name) {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.__wsLog = [];
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const socket = new target(...args);
        socket.addEventListener('close', (event) => {
          window.__wsLog.push({ code: event.code, reason: String(event.reason).slice(0, 60) });
        });
        return socket;
      },
    });
    // A real picker cannot open in a headless test. A moving canvas gives the
    // app a real video track, so the screen path is the same after this call.
    if (navigator.mediaDevices) {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const draw = canvas.getContext('2d');
        let tick = 0;
        const timer = setInterval(() => {
          tick += 1;
          draw.fillStyle = tick % 2 === 0 ? '#4752c4' : '#7983f5';
          draw.fillRect(0, 0, canvas.width, canvas.height);
        }, 250);
        const stream = canvas.captureStream(4);
        const track = stream.getVideoTracks()[0];
        track?.addEventListener('ended', () => clearInterval(timer));
        return stream;
      };
    }
  });
  const page = await context.newPage();
  const username = `${name}_${STAMP}`;
  const displayNames = {
    call_a: 'Call A',
    call_b: 'Call B',
    call_g1: 'Call G1',
    call_g2: 'Call G2',
    call_g3: 'Call G3',
  };
  const registered = await api(context, 'POST', '/api/auth/register', {
    username,
    displayName: displayNames[name] ?? name,
    password: PASSWORD,
    email: `${username}@example.test`,
  });
  if (registered.status !== 201) {
    throw new Error(`register ${username}: ${registered.status} ${JSON.stringify(registered.body)}`);
  }
  if (registered.body?.verify) {
    if (!registered.body.debugCode) {
      throw new Error('email verification is on and no debug code came back; turn mail off for this test');
    }
    const verified = await api(context, 'POST', '/api/auth/verify-email', {
      username,
      code: registered.body.debugCode,
    });
    if (verified.status !== 200) {
      throw new Error(`verify ${username}: ${verified.status} ${JSON.stringify(verified.body)}`);
    }
  }
  const me = await api(context, 'GET', '/api/me');
  if (me.status !== 200 || !me.body?.user?.id) {
    throw new Error(`me ${username}: ${me.status}`);
  }
  return { context, page, username, user: me.body.user };
}

async function cleanup(account) {
  if (!account) return;
  try {
    const boot = await api(account.context, 'GET', '/api/bootstrap');
    for (const guild of boot.body?.guilds ?? []) {
      await api(account.context, 'DELETE', `/api/guilds/${guild.id}`);
    }
    await api(account.context, 'DELETE', '/api/account', { password: PASSWORD, confirm: 'DELETE' });
  } catch {
    /* the throwaway database may already be gone */
  }
  await account.context.close().catch(() => undefined);
}

async function videoCount(page) {
  return page.evaluate(
    () => [...document.querySelectorAll('video')].filter((video) => video.videoWidth > 0).length,
  );
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

let a = null;
let b = null;
let g1 = null;
let g2 = null;
let g3 = null;
try {
  const config = await fetch(`${BASE}/api/config`);
  note(config.ok, 'the server answers', `${BASE}`);
  if (!config.ok) throw new Error('server is not running');

  a = await makeAccount(browser, 'call_a');
  b = await makeAccount(browser, 'call_b');
  note(true, 'two accounts made');

  const friend = await api(a.context, 'POST', '/api/friends/request', { username: b.username });
  note(friend.status === 201, 'friend request', String(friend.status));
  const accept = await api(b.context, 'POST', '/api/friends/accept', { userId: a.user.id });
  note(accept.status === 200, 'friend accepted', String(accept.status));
  const dm = await api(a.context, 'POST', '/api/dms', { userId: b.user.id });
  const dmId = dm.body?.dm?.id ?? dm.body?.id;
  note(dm.status === 201 && Boolean(dmId), 'direct message opened', String(dm.status));
  if (!dmId) throw new Error('no dm id');

  await a.page.goto(`${BASE}/dm/${dmId}`, { waitUntil: 'domcontentloaded' });
  await b.page.goto(`${BASE}/dm/${dmId}`, { waitUntil: 'domcontentloaded' });
  await a.page.locator('[title="Call"]').first().waitFor({ timeout: 20000 });
  note(true, 'both opened the conversation');

  await a.page.locator('[title="Call"]').first().click();
  const ringing = await until(
    async () => (await b.page.getByRole('button', { name: 'Join', exact: true }).count()) > 0,
    20000,
  );
  note(ringing, 'the other side rings');
  if (!ringing) throw new Error('no ring');
  const ringCardsInThread = await b.page.locator('text=Call A is calling').count();
  note(ringCardsInThread === 1, 'the open conversation shows one ring card', String(ringCardsInThread));
  await b.page.screenshot({ path: path.join(results, 'incoming-thread.png') }).catch(() => {});

  // Step away from the conversation while it rings: the floating ringer must
  // still show the caller and take the call.
  await b.page.getByRole('complementary').getByRole('button', { name: 'Friends', exact: true }).click();
  const floatingRing = await until(
    async () =>
      (await b.page.locator('text=Call A is calling').count()) === 1 &&
      (await b.page.locator('text=One to one voice call').count()) === 0,
    10000,
  );
  note(floatingRing, 'the ringer shows on another view');
  await b.page.screenshot({ path: path.join(results, 'incoming-ringer.png') }).catch(() => {});
  await b.page.getByRole('button', { name: 'Join', exact: true }).first().click();

  const joined = await until(
    async () => (await b.page.locator('text=In a call with').count()) > 0,
    20000,
  );
  note(joined, 'the other side joined');
  if (!joined) throw new Error('no call');

  const quality = await until(
    async () => (await a.page.locator('[title^="Connection:"]').count()) > 0,
    15000,
  );
  note(quality, 'the call shows a quality dot');

  await a.page.locator('[title="Turn the camera on"]').first().click();
  const cameraOn = await until(
    async () => (await a.page.locator('[title="Turn the camera off"]').count()) > 0,
    15000,
  );
  note(cameraOn, 'camera on');

  await a.page.locator('[title="Share screen"]').first().click();
  const sharing = await until(
    async () => (await a.page.locator('[title="Stop sharing"]').count()) > 0,
    20000,
  );
  note(sharing, 'screen shared');

  const twoPictures = await until(async () => (await videoCount(b.page)) >= 2, 25000);
  note(twoPictures, 'the other side sees the camera and the screen', String(await videoCount(b.page)));
  await b.page.screenshot({ path: path.join(results, 'before-camera-off.png') }).catch(() => {});
  await a.page.screenshot({ path: path.join(results, 'call-thread.png') }).catch(() => {});

  // Step away from the thread: the dock must keep the call and both pictures
  // in view, and its title must open the conversation again.
  await a.page.getByRole('complementary').getByRole('button', { name: 'Friends', exact: true }).click();
  const dockShown = await until(
    async () =>
      (await a.page.locator('text=In a call with Call B').count()) > 0 &&
      (await a.page.locator('[title="Open this conversation"]').count()) > 0,
    15000,
  );
  note(dockShown, 'the call dock shows on another view');
  if (!dockShown) throw new Error('no call dock');
  const dockControls =
    (await a.page.locator('[title="Mute"], [title="Unmute"]').count()) > 0 &&
    (await a.page.locator('[title="Stop sharing"]').count()) > 0 &&
    (await a.page.locator('[title="Turn the camera off"]').count()) > 0 &&
    (await a.page.locator('[title="Leave call"]').count()) > 0;
  note(dockControls, 'the dock has mute, screen, camera and leave controls');
  const dockPictures = await until(
    async () =>
      (await a.page.locator('text=Your camera').count()) > 0 &&
      (await a.page.locator('text=Your screen').count()) > 0,
    15000,
  );
  note(dockPictures, 'the dock shows the camera and the screen');
  const dockPlaying = await until(
    async () =>
      await a.page.evaluate(() => {
        const dock = document.querySelector('[title="Open this conversation"]')?.closest('.fixed');
        const videos = [...(dock?.querySelectorAll('video') ?? [])];
        return (
          videos.length >= 2 &&
          videos.every((video) => video.videoWidth > 0 && video.readyState >= 2 && !video.paused)
        );
      }),
    15000,
  );
  note(dockPlaying, 'the dock pictures are playing');
  await wait(400);
  await a.page.screenshot({ path: path.join(results, 'call-dock.png') }).catch(() => {});
  await a.page.locator('[title="Open this conversation"]').click();
  const backInThread = await until(
    async () =>
      (await a.page.locator('[title="Open this conversation"]').count()) === 0 &&
      (await a.page.locator('text=In a call with Call B').count()) > 0,
    10000,
  );
  note(backInThread, 'the dock opens the call thread again');
  if (!backInThread) throw new Error('did not return to the call thread');

  // The test that failed in the old build: the camera stops, the screen stays.
  await a.page.locator('[title="Turn the camera off"]').first().click();
  const onePicture = await until(async () => (await videoCount(b.page)) === 1, 20000);
  const screenText = (await b.page.locator('text=Their screen').count()) > 0;
  const stillInCall = (await b.page.locator('[title="Leave call"]').count()) > 0;
  const closes = await b.page.evaluate(() => window.__wsLog ?? []);
  note(onePicture, 'the camera picture leaves the other side');
  note(screenText, 'the screen is still named on the other side');
  note(stillInCall, 'the call is still open on the other side');
  note(
    !closes.some((entry) => entry.code === 1008),
    'the server did not close the call for slow frames',
    JSON.stringify(closes),
  );
  await b.page.screenshot({ path: path.join(results, 'after-camera-off.png') }).catch(() => {});

  // The person is online while their socket is open. After it closes the other
  // side must stop showing a green dot, even though the saved status column
  // still says "online": that column is a preference, not presence.
  const online = (await a.page.locator('[title="Online"]').count()) > 0;
  note(online, 'the other side reads online while connected');
  await b.context.close();
  const offline = await until(
    async () =>
      (await a.page.locator('[title="Offline"], [title="Last seen"]').count()) > 0,
    20000,
  );
  note(offline, 'the other side stops reading online after its socket closes');

  /* --------------------------------------------------------- group call */

  g1 = await makeAccount(browser, 'call_g1');
  g2 = await makeAccount(browser, 'call_g2');
  g3 = await makeAccount(browser, 'call_g3');
  note(true, 'three group accounts made');
  for (const other of [g2, g3]) {
    const ask = await api(g1.context, 'POST', '/api/friends/request', { username: other.username });
    const yes = await api(other.context, 'POST', '/api/friends/accept', { userId: g1.user.id });
    note(ask.status === 201 && yes.status === 200, `group friend ${other.username} added`);
  }
  const groupName = `Call Group ${STAMP}`;
  const group = await api(g1.context, 'POST', '/api/dms/group', {
    userIds: [g2.user.id, g3.user.id],
    name: groupName,
  });
  const groupId = group.body?.dm?.id;
  note(group.status === 201 && Boolean(groupId), 'the call group was made', String(group.status));
  if (!groupId) throw new Error('no group dm id');

  for (const side of [g1, g2, g3]) {
    await side.page.goto(`${BASE}/dm/${groupId}`, { waitUntil: 'domcontentloaded' });
    await side.page.locator('[title="Call"]').first().waitFor({ timeout: 20000 });
  }
  note(true, 'all three opened the group conversation');

  await g1.page.locator('[title="Call"]').first().click();
  const groupRinging = await until(
    async () =>
      (await g2.page.locator(`text=Call G1 is calling`).count()) > 0 &&
      (await g3.page.locator(`text=Call G1 is calling`).count()) > 0 &&
      (await g2.page.locator(`text=Group call · ${groupName}`).count()) > 0 &&
      (await g3.page.locator(`text=Group call · ${groupName}`).count()) > 0,
    20000,
  );
  note(groupRinging, 'both other group members ring with the group call label');
  if (!groupRinging) throw new Error('group did not ring');

  // A reload while the call is open loses socket events. The DM list carries
  // the server's active-call snapshot, so the Join call card must still show.
  await g2.page.reload({ waitUntil: 'domcontentloaded' });
  await g2.page.locator('[title="Call"]').first().waitFor({ timeout: 20000 });
  const joinCardAfterReload = await until(
    async () => (await g2.page.getByRole('button', { name: 'Join call', exact: true }).count()) > 0,
    20000,
  );
  note(joinCardAfterReload, 'a reloaded member still sees the Join call card');
  await g2.page.getByRole('button', { name: 'Join call', exact: true }).first().click();
  const g2Joined = await until(
    async () => (await g2.page.locator(`text=In ${groupName} call`).count()) > 0,
    20000,
  );
  note(g2Joined, 'the second member joins the group call');
  const g1Connected = await until(
    async () => (await g1.page.locator(`text=In ${groupName} call`).count()) > 0,
    20000,
  );
  note(g1Connected, 'the caller sees the group call answer');

  await g3.page.getByRole('button', { name: 'Join', exact: true }).first().click();
  const g3Joined = await until(
    async () => (await g3.page.locator(`text=In ${groupName} call`).count()) > 0,
    20000,
  );
  note(g3Joined, 'the third member joins the same group call');
  if (!g3Joined) throw new Error('third member did not join');

  const mixerSlider = g2.page.getByLabel('Volume for Call G1');
  const mixerShown = await mixerSlider
    .waitFor({ timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  note(mixerShown, 'a call volume slider shows for another member');
  if (mixerShown) {
    await mixerSlider.fill('50');
    const saved = await g2.page.evaluate(() => localStorage.getItem('cove.volumes'));
    let volumes = {};
    try {
      volumes = JSON.parse(saved ?? '{}');
    } catch {
      volumes = {};
    }
    note(volumes[g1.user.id] === 0.5, 'the per-person volume is kept on this device');
  }

  // A camera from the middle member must reach both of the others, which
  // proves the browser mesh carries more than one peer in a group call.
  await g2.page.locator('[title="Turn the camera on"]').first().click();
  const bothSeeCamera = await until(
    async () => (await videoCount(g1.page)) >= 1 && (await videoCount(g3.page)) >= 1,
    30000,
  );
  note(
    bothSeeCamera,
    'both other members receive the group camera feed',
    `${await videoCount(g1.page)}/${await videoCount(g3.page)}`,
  );
  await g1.page.screenshot({ path: path.join(results, 'group-call.png') }).catch(() => {});

  await g2.page.locator('[title="Leave call"]').first().click();
  const stayedAfterLeave = await until(
    async () =>
      (await g1.page.locator(`text=In ${groupName} call`).count()) > 0 &&
      (await g3.page.locator(`text=In ${groupName} call`).count()) > 0,
    10000,
  );
  note(stayedAfterLeave, 'one member leaving keeps the group call open for the others');
  await g1.page.locator('[title="Leave call"]').first().click();
  const g3Stayed = await until(
    async () => (await g3.page.locator(`text=In ${groupName} call`).count()) > 0,
    10000,
  );
  note(g3Stayed, 'the last pair keeps the call after another leaves');
  await g3.page.locator('[title="Leave call"]').first().click();
  const groupEnded = await until(
    async () => (await g3.page.locator(`text=In ${groupName} call`).count()) === 0,
    10000,
  );
  note(groupEnded, 'the last member can leave the group call');
} catch (error) {
  failures += 1;
  console.error('error:', error.message);
  for (const [name, side] of [['a', a], ['b', b], ['g1', g1], ['g2', g2], ['g3', g3]]) {
    if (side) {
      await side.page
        .screenshot({ path: path.join(results, `error-${name}.png`) })
        .catch(() => {});
    }
  }
} finally {
  await cleanup(g1);
  await cleanup(g2);
  await cleanup(g3);
  await cleanup(a);
  await cleanup(b);
  await browser.close();
}

console.log(failures === 0 ? 'call e2e passed' : `call e2e failed: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
