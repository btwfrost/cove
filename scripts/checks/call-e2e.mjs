// A real direct call between two browsers, with a camera and a shared screen.
//
// It starts nothing itself: point CALL_BASE at a running server (the CI job
// starts one on a throwaway database first). The camera is Chrome's fake
// device; getDisplayMedia is replaced with a moving canvas so the screen share
// works in headless browsers and sends real frames.
//
// It checks received audio and decoded video, mute, deafen, and recovery after
// a socket interruption. Browser-generated media goes through real WebRTC;
// only the microphone and headless screen picker are replaced with test media.
// Set CALL_AUDIO_FILE=/path/voice.wav to feed that WAV through Chromium's fake
// microphone instead of the built-in tone, so spoken audio tests the real
// getUserMedia capture path too.
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const BASE = String(process.env.CALL_BASE || 'http://127.0.0.1:8787').replace(/\/$/, '');
const AUDIO_FILE = String(process.env.CALL_AUDIO_FILE || '').trim();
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
  const write = method !== 'GET' && method !== 'HEAD';
  const response = await context.request.fetch(`${BASE}${pathname}`, {
    method,
    data,
    ...(write ? { headers: { origin: BASE } } : {}),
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
  await context.addInitScript(({ useAudioFile }) => {
    window.__wsLog = [];
    window.__callSockets = [];
    window.__callPeers = [];
    // A fake Notification API records what the app asks and shows, and lets a
    // test make the page look hidden without a real background window.
    window.__notices = [];
    window.__noticeAsks = 0;
    window.__focused = false;
    window.__unfocused = false;
    window.__hidden = false;
    let noticePermission = 'default';
    function FakeNotification(title, options) {
      window.__notices.push({ title, body: options?.body ?? '' });
      this.onclick = null;
      this.close = () => {};
    }
    Object.defineProperty(FakeNotification, 'permission', { get: () => noticePermission });
    FakeNotification.requestPermission = () => {
      window.__noticeAsks += 1;
      noticePermission = 'granted';
      return Promise.resolve('granted');
    };
    window.Notification = FakeNotification;
    const realHasFocus = document.hasFocus.bind(document);
    document.hasFocus = () =>
      window.__focused ? true : window.__unfocused ? false : realHasFocus();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => Boolean(window.__hidden),
    });
    // Record the actual connections without changing how the app uses them.
    const Native = window.WebSocket;
    const messageOn = Object.getOwnPropertyDescriptor(Native.prototype, 'onmessage');
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const socket = new target(...args);
        window.__callSockets.push(socket);
        socket.addEventListener('close', (event) => {
          window.__wsLog.push({ code: event.code, reason: String(event.reason).slice(0, 60) });
        });
        // A test can drop the voice:join event of one person to prove the
        // caller still leaves "Ringing…" when that event goes missing.
        if (messageOn?.get && messageOn?.set) {
          Object.defineProperty(socket, 'onmessage', {
            configurable: true,
            get() {
              return messageOn.get.call(this);
            },
            set(handler) {
              if (typeof handler !== 'function') {
                messageOn.set.call(this, null);
                return;
              }
              messageOn.set.call(this, function (event) {
                if (window.__dropVoiceJoinFrom && typeof event.data === 'string') {
                  try {
                    const data = JSON.parse(event.data);
                    if (data?.type === 'voice:join' && data.userId === window.__dropVoiceJoinFrom) {
                      return;
                    }
                  } catch {
                    /* not JSON: pass it through */
                  }
                }
                return handler.call(this, event);
              });
            },
          });
        }
        return socket;
      },
    });
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
      construct(target, args) {
        const peer = new target(...args);
        window.__callPeers.push(peer);
        return peer;
      },
    });
    // Use a steady audible tone instead of depending on the runner's audio
    // device. It is a real track encoded and sent by the browser.
    localStorage.setItem('cove.noisegate', 'off');
    if (!useAudioFile && navigator.mediaDevices) {
      const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (!constraints?.audio || constraints.video) return getUserMedia(constraints);
        const audio = new AudioContext();
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        const destination = audio.createMediaStreamDestination();
        oscillator.frequency.value = 440;
        gain.gain.value = 0.25;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        await audio.resume();
        return destination.stream;
      };
    }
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
  }, { useAudioFile: Boolean(AUDIO_FILE) });
  const page = await context.newPage();
  const username = `${name}_${STAMP}`;
  const displayNames = {
    call_a: 'Call A',
    call_b: 'Call B',
    call_g1: 'Call G1',
    call_g2: 'Call G2',
    call_g3: 'Call G3',
    call_m1: 'Call M1',
    call_m2: 'Call M2',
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

// Measure actual received packets and samples from the app's remote audio
// player. The analyser reads the received stream, not the synthetic source.
async function sampleAudio(page) {
  return page.evaluate(async () => {
    const player = [...document.querySelectorAll('audio')].find(
      (element) => element.srcObject instanceof MediaStream,
    );
    const peer = window.__callPeers.find((entry) => entry.connectionState === 'connected');
    if (!player || !peer) return { present: false, rms: 0, packets: 0, playerMuted: null };
    const packets = async () => {
      const stats = await peer.getStats();
      return [...stats.values()]
        .filter((entry) => entry.type === 'inbound-rtp' && entry.kind === 'audio')
        .reduce((sum, entry) => sum + (entry.packetsReceived ?? 0), 0);
    };
    const before = await packets();
    const audio = new AudioContext();
    const source = audio.createMediaStreamSource(player.srcObject);
    const analyser = audio.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    await audio.resume();
    const samples = new Float32Array(analyser.fftSize);
    let sum = 0;
    // Discard the first few readings while the analyser fills its buffer.
    for (let i = 0; i < 15; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      analyser.getFloatTimeDomainData(samples);
      if (i >= 5) {
        sum += Math.sqrt(samples.reduce((total, value) => total + value * value, 0) / samples.length);
      }
    }
    const after = await packets();
    source.disconnect();
    await audio.close();
    return { present: true, rms: sum / 10, packets: Math.max(0, after - before), playerMuted: player.muted };
  });
}

async function waitForAudio(page, audible, timeout = 20000) {
  let sample = null;
  const ok = await until(async () => {
    sample = await sampleAudio(page);
    return sample.present && sample.packets > 0 && (audible ? sample.rms > 0.01 : sample.rms < 0.005);
  }, timeout, 100);
  return { ok, sample };
}

// Each inbound video stream must decode new frames over the sample period.
async function decodedVideoStreams(page) {
  return page.evaluate(async () => {
    const peer = window.__callPeers.find((entry) => entry.connectionState === 'connected');
    if (!peer) return 0;
    const read = async () => {
      const stats = await peer.getStats();
      return new Map(
        [...stats.values()]
          .filter((entry) => entry.type === 'inbound-rtp' && entry.kind === 'video')
          .map((entry) => [entry.id, entry.framesDecoded ?? 0]),
      );
    };
    const before = await read();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const after = await read();
    return [...after].filter(([id, frames]) => before.has(id) && frames > before.get(id)).length;
  });
}

const browserArgs = [
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
];
if (AUDIO_FILE) browserArgs.push(`--use-file-for-fake-audio-capture=${AUDIO_FILE}`);
const browser = await chromium.launch({ headless: true, args: browserArgs });

let a = null;
let b = null;
let g1 = null;
let g2 = null;
let g3 = null;
let m1 = null;
let m2 = null;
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

  // The first key press after sign-in asks the browser for notice permission.
  await b.page.keyboard.press('Shift');
  const asked = await until(
    async () => (await b.page.evaluate(() => window.__noticeAsks)) > 0,
    5000,
  );
  note(asked, 'the first gesture asks for notice permission');
  // Make B look like the window in front. A call must still show a notice,
  // even though quiet messages stay in the app while the window is focused.
  await b.page.evaluate(() => {
    window.__focused = true;
    window.__unfocused = false;
    window.__hidden = false;
  });

  await a.page.locator('[title="Call"]').first().click();
  const callerRinging = await until(async () => {
    const text = await a.page.locator('[data-call-bar]').innerText().catch(() => '');
    return text.includes('Ringing');
  }, 10000);
  note(callerRinging, 'the caller sees Ringing before the other side answers');
  const ringing = await until(
    async () => (await b.page.getByRole('button', { name: 'Accept', exact: true }).count()) > 0,
    20000,
  );
  note(ringing, 'the other side rings');
  if (!ringing) throw new Error('no ring');
  const ringCardsInThread = await b.page.locator('text=Call A is calling').count();
  note(ringCardsInThread === 1, 'the open conversation shows one ring card', String(ringCardsInThread));
  const ringCardControls =
    (await b.page.locator('[data-call-incoming]').count()) === 1 &&
    (await b.page.locator('[data-call-incoming]').getByRole('button', { name: 'Decline', exact: true }).count()) === 1 &&
    (await b.page.locator('[data-call-incoming]').getByRole('button', { name: 'Accept', exact: true }).count()) === 1;
  note(ringCardControls, 'the Discord-style incoming card has Decline and Accept');
  const ringFocusInThread = await until(
    async () =>
      await b.page.evaluate(() => {
        const active = document.activeElement;
        return (
          active instanceof HTMLElement &&
          active.getAttribute('aria-label') === 'Accept' &&
          Boolean(active.closest('[data-call-incoming]'))
        );
      }),
    3000,
  );
  note(ringFocusInThread, 'the incoming call takes keyboard focus on Accept');
  const ringNotice = await until(
    async () =>
      (await b.page.evaluate(() => window.__notices)).some(
        (notice) => notice.title === 'Incoming call' && notice.body.includes('Call A'),
      ),
    10000,
  );
  note(ringNotice, 'the called person gets a notice even when the window is in front');
  await b.page.screenshot({ path: path.join(results, 'incoming-thread.png') }).catch(() => {});
  await b.page.evaluate(() => {
    window.__focused = false;
    window.__unfocused = false;
    window.__hidden = false;
  });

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
  const ringFocusInDialog = await until(
    async () =>
      await b.page.evaluate(() => {
        const active = document.activeElement;
        return (
          active instanceof HTMLElement &&
          active.getAttribute('aria-label') === 'Accept' &&
          Boolean(active.closest('[data-call-incoming]'))
        );
      }),
    3000,
  );
  note(ringFocusInDialog, 'the floating ringer keeps keyboard focus inside the dialog');
  await b.page.screenshot({ path: path.join(results, 'incoming-ringer.png') }).catch(() => {});
  // Reload while the call still rings. The DM list snapshot must restore the
  // ring card and Join button even though the socket ring event is gone.
  await b.page.reload({ waitUntil: 'domcontentloaded' });
  const restoredRing = await until(
    async () => (await b.page.getByRole('button', { name: 'Accept', exact: true }).count()) > 0,
    20000,
  );
  note(restoredRing, 'a reloaded person still gets the ring and can answer');
  if (!restoredRing) throw new Error('no restored ring');
  // Drop the answer's voice:join event on the caller, to mimic the join event
  // going missing on the way. The audio signal still arrives, so the caller
  // must stop saying Ringing from that proof.
  await a.page.evaluate((id) => {
    window.__dropVoiceJoinFrom = id;
  }, b.user.id);
  await b.page.getByRole('button', { name: 'Accept', exact: true }).first().click();

  const joined = await until(
    async () => (await b.page.locator('text=In a call with').count()) > 0,
    20000,
  );
  note(joined, 'the other side joined');
  if (!joined) throw new Error('no call');
  const callerAnswered = await until(async () => {
    const text = await a.page.locator('[data-call-bar]').innerText().catch(() => '');
    return text.includes('In a call with Call B') && !text.includes('Ringing');
  }, 20000);
  note(callerAnswered, 'the caller leaves Ringing when the other side answers');
  if (!callerAnswered) throw new Error('the caller stayed on Ringing after the answer');
  await a.page.evaluate(() => {
    window.__dropVoiceJoinFrom = '';
  });

  const quality = await until(
    async () => (await a.page.locator('[title^="Connection:"]').count()) > 0,
    15000,
  );
  note(quality, 'the call shows a quality dot');

  const audioFromA = await waitForAudio(b.page, true);
  const audioFromB = await waitForAudio(a.page, true);
  note(audioFromA.ok, 'B receives audible audio packets from A', JSON.stringify(audioFromA.sample));
  note(audioFromB.ok, 'A receives audible audio packets from B', JSON.stringify(audioFromB.sample));
  if (!audioFromA.ok || !audioFromB.ok) throw new Error('the initial audio path did not connect');
  const voiceTuning = await a.page.evaluate(() => {
    const peer = (window.__callPeers || []).find((entry) => entry.connectionState === 'connected');
    const audioSender = peer?.getSenders().find((sender) => sender.track?.kind === 'audio');
    const audioReceiver = peer?.getReceivers().find((receiver) => receiver.track?.kind === 'audio');
    const encoding = audioSender?.getParameters().encodings?.[0];
    return {
      maxBitrate: encoding?.maxBitrate ?? null,
      priority: encoding?.priority ?? null,
      jitterBufferTarget: audioReceiver?.jitterBufferTarget ?? null,
    };
  });
  note(
    voiceTuning.maxBitrate === 64_000 && voiceTuning.priority === 'high',
    'voice sends use the 64 kbps default limit with high priority',
    JSON.stringify(voiceTuning),
  );
  note(
    voiceTuning.jitterBufferTarget === 60,
    'voice receives use the 60 ms jitter target',
    JSON.stringify(voiceTuning),
  );

  await a.page.locator('[data-call-bar] [title="Mute"]').first().click();
  const muted = await waitForAudio(b.page, false);
  note(muted.ok, 'A muting stops audible audio at B', JSON.stringify(muted.sample));
  await a.page.locator('[data-call-bar] [title="Unmute"]').first().click();
  const unmuted = await waitForAudio(b.page, true);
  note(unmuted.ok, 'A unmuting restores audio at B', JSON.stringify(unmuted.sample));

  // Deafen mutes B's remote player and also silences B's microphone.
  await b.page.locator('[title="Deafen"]').first().click();
  const deafened = await waitForAudio(a.page, false);
  const bPlayerMuted = await b.page.evaluate(() => {
    const player = [...document.querySelectorAll('audio')].find(
      (element) => element.srcObject instanceof MediaStream,
    );
    return player?.muted === true;
  });
  note(deafened.ok && bPlayerMuted, 'B deafening mutes playback and B’s microphone', JSON.stringify(deafened.sample));
  await b.page.locator('[title="Undeafen"]').first().click();
  const undeafened = await waitForAudio(a.page, true);
  const bPlayerUnmuted = await b.page.evaluate(() => {
    const player = [...document.querySelectorAll('audio')].find(
      (element) => element.srcObject instanceof MediaStream,
    );
    return player?.muted === false && !player.paused;
  });
  note(undeafened.ok && bPlayerUnmuted, 'B undeafening restores playback and B’s microphone', JSON.stringify(undeafened.sample));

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
  const videoFrames = await until(async () => (await decodedVideoStreams(b.page)) >= 2, 20000, 100);
  note(videoFrames, 'B decodes new frames from both the camera and the screen');

  // Close only B's app socket to simulate an interruption. The app must
  // reconnect and rebuild real audio and video without another Join click.
  const interrupted = await b.page.evaluate(() => {
    const socket = window.__callSockets.findLast((entry) => entry.readyState === WebSocket.OPEN);
    if (!socket) return false;
    socket.close(4000, 'test interruption');
    return true;
  });
  note(interrupted, 'B’s connection was interrupted');
  const reconnected = await until(
    async () =>
      (await b.page.evaluate(() => window.__callSockets.filter((socket) => socket.readyState === WebSocket.OPEN).length)) > 0 &&
      (await b.page.locator('[title="Leave call"]').count()) > 0,
    20000,
  );
  note(reconnected, 'B rejoins the call after its connection returns');
  const recoveredAudio = await waitForAudio(b.page, true, 25000);
  const recoveredVideo = await until(async () => (await decodedVideoStreams(b.page)) >= 2, 25000, 100);
  note(recoveredAudio.ok, 'audio recovers after reconnect', JSON.stringify(recoveredAudio.sample));
  note(recoveredVideo, 'camera and screen frames recover after reconnect');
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
  const quietAfterLeave = await until(async () => {
    const text = await a.page.locator('[data-call-bar]').innerText().catch(() => '');
    return text !== '' && !text.includes('Ringing');
  }, 15000);
  note(quietAfterLeave, 'the caller left alone after the other person leaves does not ring');

  /* --------------------------------------------------------- missed call */

  m1 = await makeAccount(browser, 'call_m1');
  m2 = await makeAccount(browser, 'call_m2');
  const missedFriendAsk = await api(m1.context, 'POST', '/api/friends/request', { username: m2.username });
  const missedFriendYes = await api(m2.context, 'POST', '/api/friends/accept', { userId: m1.user.id });
  note(missedFriendAsk.status === 201 && missedFriendYes.status === 200, 'missed-call accounts are friends');
  const missedDm = await api(m1.context, 'POST', '/api/dms', { userId: m2.user.id });
  const missedDmId = missedDm.body?.dm?.id ?? missedDm.body?.id;
  note(missedDm.status === 201 && Boolean(missedDmId), 'missed-call conversation opened');
  if (!missedDmId) throw new Error('no missed-call dm id');
  for (const side of [m1, m2]) {
    await side.page.goto(`${BASE}/dm/${missedDmId}`, { waitUntil: 'domcontentloaded' });
    await side.page.locator('[title="Call"]').first().waitFor({ timeout: 20000 });
  }
  await m1.page.locator('[title="Call"]').first().click();
  const m2Rang = await until(
    async () => (await m2.page.getByRole('button', { name: 'Decline', exact: true }).count()) > 0,
    20000,
  );
  note(m2Rang, 'the second person rings for the missed-call test');
  if (!m2Rang) throw new Error('missed-call ring did not show');
  const missedFocus = await until(
    async () =>
      await m2.page.evaluate(() => {
        const active = document.activeElement;
        return (
          active instanceof HTMLElement &&
          active.getAttribute('aria-label') === 'Accept' &&
          Boolean(active.closest('[data-call-incoming]'))
        );
      }),
    3000,
  );
  note(missedFocus, 'the incoming call focuses Accept for keyboard users');
  await m2.page.screenshot({ path: path.join(results, 'incoming-discord-card.png') }).catch(() => {});
  await m2.page.keyboard.press('Escape');
  const missedCard = await until(async () => {
    const text = await m2.page.locator('[data-missed-call]').first().innerText().catch(() => '');
    return text.includes('Missed call from Call M1');
  }, 15000);
  note(missedCard, 'Escape declines the call and adds a Discord-style missed-call card');
  const missedControls =
    (await m2.page.locator('[data-missed-call]').getByRole('button', { name: 'Call back', exact: true }).count()) > 0 &&
    (await m2.page.getByRole('button', { name: 'Dismiss missed call', exact: true }).count()) > 0;
  note(missedControls, 'the missed-call card has Call back and Dismiss');
  const callerEnded = await until(
    async () =>
      (await m1.page.locator('[title="Call"]').count()) > 0 &&
      (await m1.page.locator('[data-call-bar]').count()) === 0,
    15000,
  );
  note(callerEnded, 'the caller call ends after the decline');
  await m2.page.screenshot({ path: path.join(results, 'missed-call-card.png') }).catch(() => {});
  await m2.page.reload({ waitUntil: 'domcontentloaded' });
  await m2.page.locator('[title="Call"]').first().waitFor({ timeout: 20000 });
  const missedPersists = await until(
    async () =>
      (await m2.page.locator('[data-missed-call]').first().innerText().catch(() => '')).includes(
        'Missed call from Call M1',
      ),
    15000,
  );
  note(missedPersists, 'the missed-call card stays after a reload');
  await m2.page.locator('[data-missed-call]').getByRole('button', { name: 'Call back', exact: true }).click();
  const missedCleared = await until(async () => {
    const list = await api(m2.context, 'GET', `/api/dms/${missedDmId}/missed`);
    return list.status === 200 && (list.body?.missed ?? []).every((item) => item.caller?.displayName !== 'Call M1');
  }, 10000);
  note(missedCleared, 'Call back clears the missed call on the server');
  const callbackRang = await until(
    async () => (await m1.page.getByRole('button', { name: 'Decline', exact: true }).count()) > 0,
    20000,
  );
  note(callbackRang, 'Call back starts a new call and rings the other person');
  if (callbackRang) await m1.page.getByRole('button', { name: 'Decline', exact: true }).click();
  const backMissed = await until(
    async () =>
      (await m1.page.locator('[data-missed-call]').first().innerText().catch(() => '')).includes(
        'Missed call from Call M2',
      ),
    15000,
  );
  note(backMissed, 'the declined call back leaves a missed-call card for the caller');
  if (backMissed) {
    await m1.page.getByRole('button', { name: 'Dismiss missed call', exact: true }).first().click();
    const dismissed = await until(
      async () => (await m1.page.locator('[data-missed-call]').count()) === 0,
      5000,
    );
    note(dismissed, 'Dismiss removes the missed-call card');
    await m1.page.reload({ waitUntil: 'domcontentloaded' });
    await m1.page.locator('[title="Call"]').first().waitFor({ timeout: 20000 });
    await wait(600);
    note((await m1.page.locator('[data-missed-call]').count()) === 0, 'a dismissed missed call stays gone after a reload');
  }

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

  await g3.page.getByRole('button', { name: 'Accept', exact: true }).first().click();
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
  for (const [name, side] of [['a', a], ['b', b], ['g1', g1], ['g2', g2], ['g3', g3], ['m1', m1], ['m2', m2]]) {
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
  await cleanup(m1);
  await cleanup(m2);
  await cleanup(a);
  await cleanup(b);
  await browser.close();
}

console.log(failures === 0 ? 'call e2e passed' : `call e2e failed: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
