import { playSound } from './sounds';
import { dismissDmCall, store, toast } from './store';
import {
  applySink,
  preferredInput,
  preferredOutput,
  setPreferredInput,
  setPreferredOutput,
} from './audioDevices';

type Send = (payload: Record<string, unknown>) => void;

type Signal =
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit | null }
  | { kind: 'screen'; sharing: boolean }
  | { kind: 'camera'; on: boolean }
  | { kind: 'bye' };

const FALLBACK_ICE: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

let iceServers: RTCIceServer[] = FALLBACK_ICE;
let iceLoaded = false;
let iceLoadedAt = 0;
// A TURN password is temporary. Keeping the first answer for the life of the
// tab meant a call made hours later could try a dead relay and then stall on
// "connecting". Thirty minutes is shorter than every provider's lifetime.
const ICE_TTL_MS = 30 * 60_000;

/**
 * What the call can tell the person about a connection that is not working.
 * `relay` says whether this server hands out a TURN relay at all, so "no direct
 * path" can be told apart from "a relay is configured but the call still failed".
 */
export type VoiceHealth = {
  relay: 'unknown' | 'on' | 'off';
  failed: boolean;
  reason: string | null;
  retrying: boolean;
};

let health: VoiceHealth = { relay: 'unknown', failed: false, reason: null, retrying: false };
const healthListeners = new Set<() => void>();
// A peer that reports `connected` is a working call. The set lets the 12s
// check stay quiet when one of several peers is fine.
const connectedPeers = new Set<string>();
let connectTimer: number | null = null;

export function voiceHealthSnapshot(): VoiceHealth {
  return health;
}

export function subscribeVoiceHealth(listener: () => void) {
  healthListeners.add(listener);
  return () => {
    healthListeners.delete(listener);
  };
}

function setHealth(patch: Partial<VoiceHealth>) {
  health = { ...health, ...patch };
  for (const listener of healthListeners) listener();
}

function connectReason(): string {
  return health.relay === 'on'
    ? 'The call could not connect. Try again, or ask the operator to check the relay.'
    : 'No direct path. A relay is needed.';
}

function clearConnectTimer() {
  if (connectTimer !== null) {
    window.clearTimeout(connectTimer);
    connectTimer = null;
  }
}

/** After a join, give the peers 12 seconds to connect before saying so. */
function scheduleConnectCheck() {
  if (connectTimer !== null || !channelId) return;
  connectTimer = window.setTimeout(() => {
    connectTimer = null;
    if (!channelId || peers.size === 0) return;
    if (connectedPeers.size > 0) return;
    setHealth({ failed: true, reason: connectReason() });
  }, 12_000);
}

async function loadIceServers() {
  if (iceLoaded && Date.now() - iceLoadedAt < ICE_TTL_MS) return;
  try {
    const response = await fetch('/api/rtc-config', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`rtc-config ${response.status}`);
    const data = (await response.json()) as { iceServers?: RTCIceServer[]; provider?: string };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      iceServers = data.iceServers;
      iceLoadedAt = Date.now();
      iceLoaded = true;
    }
    if (typeof data.provider === 'string' && data.provider) {
      setHealth({
        relay: data.provider === 'cloudflare' || data.provider === 'turn' ? 'on' : 'off',
      });
    }
  } catch {
    // A temporary failure must not lock the tab to STUN forever.
    iceLoaded = false;
  }
}

let send: Send = () => undefined;
let localStream: MediaStream | null = null;
let rawStream: MediaStream | null = null;
let channelId: string | null = null;
let muted = false;
let deafened = false;
let analyserTimer: number | null = null;

const peers = new Map<string, RTCPeerConnection>();
const pendingIce = new Map<string, RTCIceCandidateInit[]>();
const reconnectTimers = new Map<string, number>();
const reconnectAttempts = new Map<string, number>();
// One offer at a time per peer. Adding a screen while an audio offer is still
// in flight used to make createOffer throw and the share never appeared.
const negotiations = new Map<string, Promise<void>>();
const audioElements = new Map<string, HTMLAudioElement>();
let audioHost: HTMLDivElement | null = null;
let playRetryInstalled = false;
const audioContextRef: { ctx: AudioContext | null } = { ctx: null };
const analysers = new Map<string, AnalyserNode>();
const analyserSources = new Map<string, MediaStreamAudioSourceNode>();
const speakingState = new Map<string, boolean>();

/* The owner's own level, for the dock bar and the moving ring on their avatar. */
let selfLevel = 0;
let selfLevelSmooth = 0;
const selfLevelListeners = new Set<() => void>();

export function subscribeSelfLevel(listener: () => void) {
  selfLevelListeners.add(listener);
  return () => {
    selfLevelListeners.delete(listener);
  };
}

export function selfLevelValue() {
  return selfLevel;
}

function publishSelfLevel(next: number) {
  if (Math.abs(next - selfLevel) < 0.008) return;
  selfLevel = next;
  for (const listener of selfLevelListeners) listener();
}

/* ------------------------------------------------------- settings and sound */

const NOISE_GATE_KEY = 'cove.noisegate';
const BITRATE_KEY = 'cove.bitrate';
export const BITRATE_CHOICES = [24, 32, 48] as const;

/** Noise gate is on unless someone turned it off. */
export function noiseGateEnabled(): boolean {
  try {
    return localStorage.getItem(NOISE_GATE_KEY) !== 'off';
  } catch {
    return true;
  }
}

function readBitrate(): number {
  try {
    const value = Number(localStorage.getItem(BITRATE_KEY));
    return (BITRATE_CHOICES as readonly number[]).includes(value) ? value : 32;
  } catch {
    return 32;
  }
}

let bitrateKbps = readBitrate();

export function voiceBitrate(): number {
  return bitrateKbps;
}

/** Changes the ceiling on what we send. No audio restart. */
export function setVoiceBitrate(kbps: number) {
  const next = (BITRATE_CHOICES as readonly number[]).includes(kbps) ? kbps : 32;
  bitrateKbps = next;
  try {
    localStorage.setItem(BITRATE_KEY, String(next));
  } catch {
    /* private mode is fine */
  }
  for (const pc of peers.values()) {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'audio') continue;
      void applyBitrate(sender);
    }
  }
}

async function applyBitrate(sender: RTCRtpSender) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrateKbps * 1000;
    await sender.setParameters(params);
  } catch {
    /* the browser keeps its default bitrate */
  }
}

/* ------------------------------------------------------------- screen share */

// A person shares one picture at a time: a screen or a camera. Two video
// tracks at once made the receiving window guess which was which, so turning
// one on turns the other off with a clear note.
let screenStream: MediaStream | null = null;
const remoteScreens = new Map<string, MediaStream>();
const screenListeners = new Set<() => void>();
let screenVersion = 0;

function changedScreens() {
  screenVersion += 1;
  for (const listener of screenListeners) listener();
}

export function subscribeScreens(listener: () => void) {
  screenListeners.add(listener);
  return () => {
    screenListeners.delete(listener);
  };
}

export function screensVersion() {
  return screenVersion;
}

export type ScreenShare = { userId: string; stream: MediaStream; local: boolean };

/** Every screen on show in the current call. */
export function screenShares(): ScreenShare[] {
  const list: ScreenShare[] = [];
  const selfId = store.get().user?.id;
  const live = (stream: MediaStream) =>
    stream.getVideoTracks().some((track) => track.readyState === 'live');
  if (screenStream && selfId && live(screenStream)) {
    list.push({ userId: selfId, stream: screenStream, local: true });
  }
  for (const [userId, stream] of remoteScreens) {
    if (userId === selfId) continue;
    // A browser stop, a closed window or a stopped track can leave the old
    // stream in the map. Never draw a dead picture, especially in a DM.
    if (!live(stream)) {
      remoteScreens.delete(userId);
      continue;
    }
    list.push({ userId, stream, local: false });
  }
  return list;
}

export function isScreenSharing() {
  return Boolean(screenStream);
}

async function addScreenToPeers() {
  if (!screenStream) return;
  const track = screenStream.getVideoTracks()[0];
  if (!track) return;
  for (const [remoteId, pc] of peers) {
    try {
      const already = pc.getSenders().some((sender) => sender.track === track);
      if (!already) pc.addTrack(track, screenStream);
      negotiate(remoteId, pc);
    } catch {
      /* one peer keeps working without the picture */
    }
  }
}

async function removeScreenFromPeers() {
  for (const [remoteId, pc] of peers) {
    try {
      const senders = pc.getSenders().filter((sender) => sender.track?.kind === 'video');
      if (senders.length === 0) continue;
      for (const sender of senders) pc.removeTrack(sender);
      negotiate(remoteId, pc);
    } catch {
      /* the peer drops the video on the next call anyway */
    }
  }
}

/** Starts sharing. Returns false when the person said no or the browser cannot. */
export async function startScreenShare(): Promise<boolean> {
  if (screenStream) return true;
  if (cameraStream) await stopCamera();
  if (!channelId) {
    toast('Join a voice room before you share your screen.', 'error');
    return false;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('This browser cannot share a screen. Try a desktop browser.', 'error');
    return false;
  }
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    toast(
      name === 'NotAllowedError'
        ? 'Screen sharing was cancelled.'
        : 'Could not start screen sharing. Allow screen capture for Cove and try again.',
      'error',
    );
    return false;
  }
  const track = screenStream.getVideoTracks()[0];
  if (track) {
    // Keep text sharp when the window is resized or the viewer is full screen.
    try {
      track.contentHint = 'detail';
    } catch {
      /* older browsers do not know contentHint */
    }
    track.addEventListener('ended', () => void stopScreenShare());
  }
  changedScreens();
  await addScreenToPeers();
  return true;
}

export async function stopScreenShare() {
  if (!screenStream) return;
  // Removing a sender does not reliably end the track on the other side, so
  // say it plainly before the renegotiation.
  if (channelId) {
    for (const remoteId of peers.keys()) {
      send({ type: 'rtc', to: remoteId, channelId, data: { kind: 'screen', sharing: false } });
    }
  }
  for (const track of screenStream.getTracks()) track.stop();
  screenStream = null;
  changedScreens();
  await removeScreenFromPeers();
}


const CAMERA_DEVICE_KEY = 'cove.camera.device';
const CAMERA_FACING_KEY = 'cove.camera.facing';
const MIRROR_KEY = 'cove.camera.mirror';

function readCameraPref(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function saveCameraPref(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* private mode is fine */
  }
}

let cameraDevice = readCameraPref(CAMERA_DEVICE_KEY);
let cameraFacing: 'user' | 'environment' =
  readCameraPref(CAMERA_FACING_KEY) === 'environment' ? 'environment' : 'user';
let cameraMirrored = readCameraPref(MIRROR_KEY) === 'on';

/** True when the person wants their own camera picture turned around. */
export function cameraMirror(): boolean {
  return cameraMirrored;
}

export function setCameraMirror(on: boolean) {
  cameraMirrored = on;
  saveCameraPref(MIRROR_KEY, on ? 'on' : 'off');
  changedCameras();
}

export function cameraFacingMode(): 'user' | 'environment' {
  return cameraFacing;
}

export function cameraDeviceId(): string {
  return cameraDevice;
}

/** Picks one camera. A running camera restarts on the new device. */
export function setCameraDevice(deviceId: string) {
  cameraDevice = deviceId;
  saveCameraPref(CAMERA_DEVICE_KEY, deviceId);
  if (isCameraOn()) void restartCamera();
}

/** Swaps the front and back camera on a phone. */
export async function flipCamera() {
  cameraDevice = '';
  saveCameraPref(CAMERA_DEVICE_KEY, '');
  cameraFacing = cameraFacing === 'user' ? 'environment' : 'user';
  saveCameraPref(CAMERA_FACING_KEY, cameraFacing);
  if (isCameraOn()) await restartCamera();
}

async function restartCamera() {
  await stopCamera();
  await startCamera();
}

/* ------------------------------------------------------------------ camera */

let cameraStream: MediaStream | null = null;
const remoteCams = new Map<string, MediaStream>();
// The signal that names an incoming picture arrives before the offer, so the
// track can go to the right window.
const remoteVideoKind = new Map<string, 'camera' | 'screen'>();
const cameraListeners = new Set<() => void>();
let cameraVersion = 0;

function changedCameras() {
  cameraVersion += 1;
  for (const listener of cameraListeners) listener();
}

export function subscribeCameras(listener: () => void) {
  cameraListeners.add(listener);
  return () => {
    cameraListeners.delete(listener);
  };
}

export function camerasVersion() {
  return cameraVersion;
}

export type CameraFeed = { userId: string; stream: MediaStream; local: boolean };

/** Every camera on show in the call. */
export function cameraFeeds(): CameraFeed[] {
  const list: CameraFeed[] = [];
  const selfId = store.get().user?.id;
  const live = (stream: MediaStream) =>
    stream.getVideoTracks().some((track) => track.readyState === 'live');
  if (cameraStream && selfId && live(cameraStream)) {
    list.push({ userId: selfId, stream: cameraStream, local: true });
  }
  for (const [userId, stream] of remoteCams) {
    if (userId === selfId) continue;
    if (!live(stream)) {
      remoteCams.delete(userId);
      continue;
    }
    list.push({ userId, stream, local: false });
  }
  return list;
}

export function isCameraOn() {
  return Boolean(cameraStream);
}

async function addCameraToPeers() {
  if (!cameraStream) return;
  const track = cameraStream.getVideoTracks()[0];
  if (!track) return;
  for (const [remoteId, pc] of peers) {
    try {
      const already = pc.getSenders().some((sender) => sender.track === track);
      if (!already) pc.addTrack(track, cameraStream);
    } catch {
      /* one peer keeps working without the picture */
      continue;
    }
    // The name goes first: the other side must know this picture is a camera
    // before the offer brings the track.
    if (channelId) send({ type: 'rtc', to: remoteId, channelId, data: { kind: 'camera', on: true } });
    negotiate(remoteId, pc);
  }
}

/** Turns the camera on. Returns false when the person said no or the browser cannot. */
export async function startCamera(): Promise<boolean> {
  if (cameraStream) return true;
  if (!channelId) {
    toast('Join a voice room before you turn on your camera.', 'error');
    return false;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('This browser cannot open a camera. Try a desktop browser.', 'error');
    return false;
  }
  if (screenStream) await stopScreenShare();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 24, max: 30 },
        ...(cameraDevice
          ? { deviceId: { ideal: cameraDevice } }
          : { facingMode: { ideal: cameraFacing } }),
      },
      audio: false,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    toast(
      name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Camera access was blocked. Allow the camera in your browser and try again.'
        : name === 'NotFoundError'
          ? 'No camera found. Plug one in and try again.'
          : 'Could not open your camera. Close other apps that use it and try again.',
      'error',
    );
    return false;
  }
  // The call may have ended while the permission prompt was open.
  if (!channelId) {
    for (const track of stream.getTracks()) track.stop();
    return false;
  }
  cameraStream = stream;
  const track = stream.getVideoTracks()[0];
  if (track) {
    try {
      track.contentHint = 'motion';
    } catch {
      /* older browsers do not know contentHint */
    }
    track.addEventListener('ended', () => void stopCamera());
  }
  changedCameras();
  await addCameraToPeers();
  return true;
}

/** Turns the camera off and takes the picture away from every peer. */
export async function stopCamera() {
  if (!cameraStream) return;
  if (channelId) {
    for (const remoteId of peers.keys()) {
      send({ type: 'rtc', to: remoteId, channelId, data: { kind: 'camera', on: false } });
    }
  }
  for (const track of cameraStream.getTracks()) track.stop();
  cameraStream = null;
  changedCameras();
  for (const [remoteId, pc] of peers) {
    try {
      const senders = pc.getSenders().filter((sender) => sender.track?.kind === 'video');
      for (const sender of senders) pc.removeTrack(sender);
      negotiate(remoteId, pc);
    } catch {
      /* the peer drops the picture on the next call anyway */
    }
  }
}

/* ---------------------------------------------------------------- mic chain */

/**
 * The microphone with a noise gate in front of it: a high pass filter, a gentle
 * compressor and a gain that drops to near silence between words.
 */
function buildGatedStream(source: MediaStream): MediaStream | null {
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctor();
    const input = ctx.createMediaStreamSource(source);
    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 85;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -28;
    compressor.knee.value = 12;
    compressor.ratio.value = 3;
    compressor.attack.value = 0.01;
    compressor.release.value = 0.18;
    const gain = ctx.createGain();
    const meter = ctx.createAnalyser();
    meter.fftSize = 512;
    meter.smoothingTimeConstant = 0.5;

    input.connect(highpass);
    highpass.connect(compressor);
    compressor.connect(gain);
    // Only the stream destination is connected: sending the microphone to the
    // speakers as well would echo the speaker back into the call.
    compressor.connect(meter);

    const destination = ctx.createMediaStreamDestination();
    gain.connect(destination);

    const buffer = new Uint8Array(512);
    const timer = window.setInterval(() => {
      meter.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const value = (buffer[i] - 128) / 128;
        sum += value * value;
      }
      const loud = Math.sqrt(sum / buffer.length) > 0.02;
      const now = ctx.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(loud ? 1 : 0.15, now, 0.04);
    }, 60);

    gateRef = { ctx, timer };
    return destination.stream;
  } catch {
    return null;
  }
}

let gateRef: { ctx: AudioContext; timer: number } | null = null;
// Bumped whenever the user joins or leaves a room. A socket that dropped must
// not resume an old room after the user has chosen another one.
let roomEpoch = 0;

export function voiceRoomEpoch() {
  return roomEpoch;
}

function stopGate() {
  if (!gateRef) return;
  window.clearInterval(gateRef.timer);
  void gateRef.ctx.close().catch(() => undefined);
  gateRef = null;
}

/** Turns the gate on or off in the running call, without a new microphone. */
export function setNoiseGate(on: boolean) {
  try {
    localStorage.setItem(NOISE_GATE_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode is fine */
  }
  if (!rawStream || !channelId) return;
  if (!on) {
    stopGate();
    swapMicTracks(rawStream.getAudioTracks()[0]);
    return;
  }
  const gated = buildGatedStream(rawStream);
  const track = gated?.getAudioTracks()[0];
  if (track) swapMicTracks(track);
}

function swapMicTracks(track: MediaStreamTrack | undefined) {
  if (!track) return;
  track.enabled = !muted && !deafened;
  for (const pc of peers.values()) {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind === 'audio') void sender.replaceTrack(track).catch(() => undefined);
    }
  }
  localStream = new MediaStream([track]);
  attachAnalyser('self', localStream);
}

export function initVoice(sendFn: Send) {
  send = sendFn;
  // A tab that was hidden can have its audio context and its players paused.
  // Resume both when it comes back, without a new join.
  if (typeof document !== 'undefined' && !playRetryInstalled) {
    playRetryInstalled = true;
    const resume = () => {
      const ctx = audioContextRef.ctx;
      if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      for (const element of audioElements.values()) {
        void element.play().catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') resume();
    });
    window.addEventListener('pointerdown', resume, { passive: true });
    window.addEventListener('keydown', resume);
  }
}

export function voiceChannelId() {
  return channelId;
}

type VoiceState = ReturnType<typeof store.get>['voice'];

function setVoiceState(patch: Partial<VoiceState>) {
  store.set((state) => ({ voice: { ...state.voice, ...patch } }));
}

function attachAnalyser(key: string, stream: MediaStream) {
  try {
    if (!audioContextRef.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioContextRef.ctx = new Ctor();
    }
    const ctx = audioContextRef.ctx;
    if (ctx.state === 'suspended') void ctx.resume();
    // A device switch replaces the microphone. Disconnect the old source so it
    // does not stay wired into the audio graph for the rest of the call.
    analyserSources.get(key)?.disconnect();
    analysers.get(key)?.disconnect();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    analysers.set(key, analyser);
    analyserSources.set(key, source);
  } catch {
    /* audio level display is optional */
  }
}

function startSpeakingLoop() {
  if (analyserTimer !== null) return;
  const buffer = new Uint8Array(512);
  analyserTimer = window.setInterval(() => {
    let changed = false;
    const selfId = store.get().user?.id ?? null;
    const silent = muted || deafened;
    let own = 0;
    for (const [key, analyser] of analysers) {
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const value = (buffer[i] - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / buffer.length);

      // The microphone is stored under 'self', but every ring on screen is
      // looked up by user id, so the owner's key is their own id.
      if (key === 'self') {
        if (selfId) {
          own = silent ? 0 : Math.min(1, Math.pow(rms / 0.22, 0.65));
          const loud = !silent && rms > 0.035;
          if (speakingState.get(selfId) !== loud) {
            speakingState.set(selfId, loud);
            changed = true;
          }
        }
        continue;
      }

      const loud = rms > 0.035;
      if (speakingState.get(key) !== loud) {
        speakingState.set(key, loud);
        changed = true;
      }
    }

    selfLevelSmooth = own > selfLevelSmooth ? own : selfLevelSmooth * 0.8 + own * 0.2;
    publishSelfLevel(silent ? 0 : selfLevelSmooth);

    if (changed) {
      const map: Record<string, boolean> = {};
      for (const [key, value] of speakingState) if (value) map[key] = true;
      setVoiceState({ speaking: map });
    }
  }, 110);
}

function stopSpeakingLoop() {
  if (analyserTimer !== null) {
    window.clearInterval(analyserTimer);
    analyserTimer = null;
  }
}

function makeAudio(remoteId: string, stream: MediaStream) {
  let element = audioElements.get(remoteId);
  if (!element) {
    element = document.createElement('audio');
    element.autoplay = true;
    element.setAttribute('playsinline', 'true');
    element.style.display = 'none';
    audioElements.set(remoteId, element);
    // A detached player works in Chrome but not in every browser or in the
    // desktop shell. Keep it in the page, hidden, so play() is reliable.
    if (!audioHost) {
      audioHost = document.createElement('div');
      audioHost.hidden = true;
      audioHost.setAttribute('aria-hidden', 'true');
      document.body.append(audioHost);
    }
    audioHost.append(element);
  }
  element.srcObject = stream;
  element.muted = deafened;
  void applySink(element, preferredOutput());
  void element.play().catch(() => {
    // Autoplay can be blocked after a tab switch. The next click or key press
    // resumes every player, not just the one that failed.
    const retry = () => {
      for (const player of audioElements.values()) void player.play().catch(() => undefined);
    };
    window.addEventListener('pointerdown', retry, { once: true, passive: true });
    window.addEventListener('keydown', retry, { once: true });
  });
}

function createPeer(remoteId: string, initiator: boolean) {
  const existing = peers.get(remoteId);
  if (existing) return existing;

  const pc = new RTCPeerConnection({ iceServers });
  peers.set(remoteId, pc);

  if (localStream) {
    for (const track of localStream.getAudioTracks()) pc.addTrack(track, localStream);
  }
  if (screenStream) {
    const picture = screenStream.getVideoTracks()[0];
    if (picture) pc.addTrack(picture, screenStream);
  }
  if (cameraStream) {
    const face = cameraStream.getVideoTracks()[0];
    if (face) pc.addTrack(face, cameraStream);
    // A peer that joins after the camera was turned on needs the same name
    // before the offer arrives, or the face lands in the screen window.
    if (channelId) send({ type: 'rtc', to: remoteId, channelId, data: { kind: 'camera', on: true } });
  }

  pc.onicecandidate = (event) => {
    if (!channelId) return;
    send({
      type: 'rtc',
      to: remoteId,
      channelId,
      data: { kind: 'ice', candidate: event.candidate ? event.candidate.toJSON() : null },
    });
  };

  pc.ontrack = (event) => {
    // Some browsers leave streams empty for a track that was added later.
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    if (event.track.kind === 'video') {
      // A camera and a screen are both video. The signal before the offer says
      // which one this is; an older client sends no name and stays a screen.
      if (remoteVideoKind.get(remoteId) === 'camera') {
        remoteCams.set(remoteId, stream);
        event.track.onended = () => {
          remoteCams.delete(remoteId);
          changedCameras();
        };
        changedCameras();
        return;
      }
      remoteScreens.set(remoteId, stream);
      event.track.onended = () => {
        remoteScreens.delete(remoteId);
        changedScreens();
      };
      changedScreens();
      return;
    }
    // The browser defaults to a large jitter buffer: smooth on a bad network,
    // but it adds a quarter of a second or more to every reply. Ask for a
    // shorter one; the browser still grows it when packets arrive late.
    try {
      event.receiver.jitterBufferTarget = 100;
    } catch {
      /* older browser: keep its default */
    }
    makeAudio(remoteId, stream);
    attachAnalyser(remoteId, stream);
    startSpeakingLoop();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      connectedPeers.add(remoteId);
      clearReconnect(remoteId);
      reconnectAttempts.delete(remoteId);
      clearConnectTimer();
      setHealth({ failed: false, reason: null, retrying: false });
      return;
    }
    if (pc.connectionState === 'failed') {
      connectedPeers.delete(remoteId);
      if (connectedPeers.size === 0) setHealth({ failed: true, reason: connectReason() });
      scheduleReconnect(remoteId, pc, 0);
      return;
    }
    if (pc.connectionState === 'disconnected') {
      // A short network change often repairs itself. Give it three seconds,
      // then restart ICE and send a fresh offer, instead of waiting forever.
      scheduleReconnect(remoteId, pc, 3_000);
      return;
    }
    if (pc.connectionState === 'closed') {
      connectedPeers.delete(remoteId);
      clearReconnect(remoteId);
      peers.delete(remoteId);
    }
  };

  if (initiator) negotiate(remoteId, pc);
  return pc;
}

function clearReconnect(remoteId: string) {
  const timer = reconnectTimers.get(remoteId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    reconnectTimers.delete(remoteId);
  }
}

function scheduleReconnect(remoteId: string, pc: RTCPeerConnection, delay: number) {
  clearReconnect(remoteId);
  const attempt = (reconnectAttempts.get(remoteId) ?? 0) + 1;
  // A dead peer must not make the browser send offers forever. Six attempts
  // cover about half a minute of a bad handover.
  if (attempt > 6) return;
  reconnectAttempts.set(remoteId, attempt);
  const timer = window.setTimeout(() => {
    reconnectTimers.delete(remoteId);
    if (!channelId || peers.get(remoteId) !== pc) return;
    if (pc.connectionState === 'connected' || pc.connectionState === 'closed') return;
    // An ICE restart alone updates the local description but sends nothing.
    // The offer is what tells the other side to gather a new path too.
    negotiate(remoteId, pc, true);
    scheduleReconnect(remoteId, pc, 6_000);
  }, delay);
  reconnectTimers.set(remoteId, timer);
}

/** Sends one offer, after the offer already in flight for that peer. */
function negotiate(remoteId: string, pc: RTCPeerConnection, iceRestart = false) {
  const previous = negotiations.get(remoteId) ?? Promise.resolve();
  const next = previous.then(async () => {
    // A share can start while the other side's offer is still being answered.
    // Wait for stable instead of dropping the picture for the rest of the call.
    if (pc.signalingState !== 'stable') {
      await new Promise<void>((resolve) => {
        const done = () => {
          if (pc.signalingState !== 'stable') return;
          pc.removeEventListener('signalingstatechange', done);
          window.clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(() => {
          pc.removeEventListener('signalingstatechange', done);
          resolve();
        }, 4000);
        pc.addEventListener('signalingstatechange', done);
      });
    }
    if (pc.signalingState !== 'stable') return;
    try {
      const offer = await pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
        iceRestart,
      });
      await pc.setLocalDescription(offer);
      if (!channelId) return;
      send({ type: 'rtc', to: remoteId, channelId, data: { kind: 'offer', sdp: pc.localDescription } });
    } catch {
      /* the peer retries on the next change */
    }
  });
  negotiations.set(remoteId, next);
  void next.finally(() => {
    if (negotiations.get(remoteId) === next) negotiations.delete(remoteId);
  });
}

export async function joinVoice(targetChannelId: string) {
  if (channelId === targetChannelId) return;
  roomEpoch += 1;

  // Stop the ring and its 45-second timer before the mic prompt, not after the
  // server answers. A slow prompt must never hang up the call being joined.
  if (targetChannelId.startsWith('dm:')) dismissDmCall(targetChannelId.slice(3));

  await loadIceServers();

  // Tell the room we are in that we left, before the next join is sent, so
  // nobody keeps a dead peer or sees us in two rooms at once.
  if (channelId) {
    send({ type: 'voice:leave', channelId });
    leaveVoice(false);
  }
  // The mic prompt can take a long time. A close or another join during the
  // prompt bumps the epoch, and this join must not connect after it.
  const joiningEpoch = roomEpoch;

  setVoiceState({ connecting: true, error: null, channelId: null, peers: [], connectedAt: null });

  let stream: MediaStream;
  let timedOut = false;
  const request = navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: { ideal: 48_000 },
      deviceId: preferredInput() ? { ideal: preferredInput() } : undefined,
    },
    video: false,
  });
  const timeout = window.setTimeout(() => {
    timedOut = true;
    const message = 'Still waiting for microphone permission. Allow the mic in your browser, then join again.';
    setVoiceState({ connecting: false, error: message });
    toast(message, 'error');
  }, 20_000);

  try {
    stream = await request;
  } catch (error) {
    window.clearTimeout(timeout);
    const name = error instanceof Error ? error.name : '';
    const message =
      name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Microphone access was blocked. Allow the mic in your browser, then join again.'
        : name === 'NotFoundError'
          ? 'No microphone found. Plug one in, then join again.'
          : 'Could not open your microphone.';
    setVoiceState({ connecting: false, error: message });
    toast(message, 'error');
    return;
  }
  window.clearTimeout(timeout);
  if (timedOut || joiningEpoch !== roomEpoch) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }

  // The microphone opened, so the new-account checklist can mark this step.
  const me = store.get().user?.id;
  if (me) {
    try {
      localStorage.setItem(`cove:onboard-voice:${me}`, '1');
    } catch {
      /* storage can be blocked */
    }
    window.dispatchEvent(new CustomEvent('cove:onboard'));
  }

  rawStream = stream;
  const gated = noiseGateEnabled() ? buildGatedStream(stream) : null;
  const micStream = gated ?? stream;
  localStream = micStream;
  channelId = targetChannelId;
  muted = false;
  deafened = false;
  const track = micStream.getAudioTracks()[0];
  if (track) track.enabled = !muted;
  attachAnalyser('self', micStream);
  startSpeakingLoop();

  send({ type: 'voice:join', channelId, muted, deafened });
}

function syncOwnEntry(nextMuted: boolean, nextDeafened: boolean) {
  if (!channelId) return;
  const room = channelId;
  const userId = store.get().user?.id;
  if (!userId) return;
  store.set((state) => ({
    voiceRooms: {
      ...state.voiceRooms,
      [room]: [
        ...(state.voiceRooms[room] ?? []).filter((entry) => entry.userId !== userId),
        { userId, muted: nextMuted, deafened: nextDeafened },
      ],
    },
  }));
}

export function onServerJoined(peersInRoom: string[]) {
  if (!channelId) return;
  setVoiceState({
    connecting: false,
    channelId,
    peers: peersInRoom.map((userId) => ({ userId, muted: false, deafened: false })),
    connectedAt: Date.now(),
  });
  // The people already in the room do not send a second join event for us, so
  // seed the room list from the server snapshot. A caller who joins second can
  // then see that the other person is already there.
  const room = channelId;
  const selfId = store.get().user?.id;
  store.set((state) => {
    const entries = new Map(
      (state.voiceRooms[room] ?? []).map((entry) => [entry.userId, entry] as const),
    );
    for (const remoteId of peersInRoom) {
      if (!entries.has(remoteId)) entries.set(remoteId, { userId: remoteId, muted: false, deafened: false });
    }
    if (selfId) entries.set(selfId, { userId: selfId, muted, deafened });
    return { voiceRooms: { ...state.voiceRooms, [room]: [...entries.values()] } };
  });
  for (const remoteId of peersInRoom) {
    if (!peers.has(remoteId)) createPeer(remoteId, true);
  }
  if (peersInRoom.length) scheduleConnectCheck();
}

export function onRemoteJoined(remoteId: string) {
  if (!channelId) return;
  if (!peers.has(remoteId)) createPeer(remoteId, false);
  scheduleConnectCheck();
}

export function onRemoteLeft(remoteId: string) {
  const pc = peers.get(remoteId);
  if (pc) {
    pc.close();
    peers.delete(remoteId);
  }
  pendingIce.delete(remoteId);
  negotiations.delete(remoteId);
  clearReconnect(remoteId);
  reconnectAttempts.delete(remoteId);
  const element = audioElements.get(remoteId);
  if (element) {
    element.srcObject = null;
    element.remove();
    audioElements.delete(remoteId);
  }
  analysers.delete(remoteId);
  speakingState.delete(remoteId);
  remoteVideoKind.delete(remoteId);
  if (remoteScreens.delete(remoteId)) changedScreens();
  if (remoteCams.delete(remoteId)) changedCameras();
}

export function handleSignal(from: string, data: Signal) {
  if (!channelId) return;

  if (data.kind === 'bye') {
    onRemoteLeft(from);
    return;
  }

  if (data.kind === 'screen') {
    remoteVideoKind.set(from, 'screen');
    if (!data.sharing && remoteScreens.delete(from)) changedScreens();
    return;
  }

  if (data.kind === 'camera') {
    remoteVideoKind.set(from, data.on ? 'camera' : 'screen');
    if (!data.on && remoteCams.delete(from)) changedCameras();
    return;
  }

  if (data.kind === 'offer') {
    const pc = createPeer(from, false);
    void (async () => {
      try {
        // Two people can press Share screen at once. Roll back our own offer
        // instead of dropping theirs, so both pictures still arrive.
        if (pc.signalingState === 'have-local-offer') {
          await pc.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
        }
        await pc.setRemoteDescription(data.sdp);
        const queued = pendingIce.get(from);
        if (queued) {
          for (const candidate of queued) await pc.addIceCandidate(candidate).catch(() => undefined);
          pendingIce.delete(from);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (!channelId) return;
        send({ type: 'rtc', to: from, channelId, data: { kind: 'answer', sdp: pc.localDescription } });
      } catch {
        /* the offer is dropped; a new one is sent on the next join */
      }
    })();
    return;
  }

  if (data.kind === 'answer') {
    const pc = peers.get(from);
    if (!pc) return;
    void (async () => {
      try {
        await pc.setRemoteDescription(data.sdp);
        const queued = pendingIce.get(from);
        if (queued) {
          for (const candidate of queued) await pc.addIceCandidate(candidate).catch(() => undefined);
          pendingIce.delete(from);
        }
      } catch {
        /* ignore late answers */
      }
    })();
    return;
  }

  if (data.kind === 'ice') {
    if (!data.candidate) return;
    const pc = peers.get(from);
    if (!pc) return;
    if (!pc.remoteDescription) {
      const list = pendingIce.get(from) ?? [];
      list.push(data.candidate);
      pendingIce.set(from, list);
      return;
    }
    void pc.addIceCandidate(data.candidate).catch(() => undefined);
  }
}

/**
 * Tries the call again after a failure: restarts ICE for each peer, or leaves
 * and rejoins the same room when no peer exists yet.
 */
export async function retryVoice() {
  if (health.retrying) return;
  setHealth({ retrying: true, failed: false, reason: null });
  const room = channelId;
  const list = [...peers.entries()];
  if (list.length) {
    for (const [remoteId, pc] of list) {
      reconnectAttempts.delete(remoteId);
      negotiate(remoteId, pc, true);
    }
    window.setTimeout(() => setHealth({ retrying: false }), 1500);
    scheduleConnectCheck();
    return;
  }
  if (!room) {
    setHealth({ retrying: false });
    return;
  }
  leaveVoice(true);
  setHealth({ retrying: false });
  await joinVoice(room);
}

export function setMuted(value: boolean) {
  const changed = muted !== value;
  muted = value;
  for (const stream of [localStream, rawStream]) {
    if (!stream) continue;
    for (const track of stream.getAudioTracks()) track.enabled = !value && !deafened;
  }
  setVoiceState({ muted: value });
  if (value) {
    // Drop the bar and the ring at once, without waiting for the next tick.
    selfLevelSmooth = 0;
    publishSelfLevel(0);
  }
  syncOwnEntry(value, deafened);
  if (channelId) send({ type: 'voice:state', channelId, muted: value, deafened });
  if (changed) playSound(value ? 'mute' : 'unmute');
}

export function setDeafened(value: boolean) {
  const changed = deafened !== value;
  deafened = value;
  for (const element of audioElements.values()) element.muted = value;
  for (const stream of [localStream, rawStream]) {
    if (!stream) continue;
    for (const track of stream.getAudioTracks()) track.enabled = !value && !muted;
  }
  setVoiceState({ deafened: value });
  if (changed) playSound(value ? 'deafen' : 'undeafen');
  if (value) {
    selfLevelSmooth = 0;
    publishSelfLevel(0);
  }
  syncOwnEntry(value || muted, value);
  if (channelId) send({ type: 'voice:state', channelId, muted: value || muted, deafened: value });
}

export async function switchMicrophone(deviceId: string) {
  setPreferredInput(deviceId);
  if (!channelId) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: { ideal: 48_000 },
        deviceId: deviceId ? { exact: deviceId } : undefined,
      },
      video: false,
    });
    // Close the old gate before the new one is built, or stopGate would close
    // the new audio context and the microphone would go silent.
    stopGate();
    const gated = noiseGateEnabled() ? buildGatedStream(stream) : null;
    const next = gated ?? stream;
    const track = next.getAudioTracks()[0];
    if (!track) {
      for (const old of stream.getTracks()) old.stop();
      return;
    }
    track.enabled = !muted && !deafened;
    for (const pc of peers.values()) {
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === 'audio') await sender.replaceTrack(track).catch(() => undefined);
      }
    }
    for (const old of rawStream?.getTracks() ?? []) old.stop();
    for (const old of localStream?.getTracks() ?? []) old.stop();
    rawStream = stream;
    localStream = next;
    attachAnalyser('self', next);
    startSpeakingLoop();
    toast('Microphone changed.', 'info');
  } catch {
    toast('Could not open that microphone. Rejoin the call and try again.', 'error');
  }
}

export async function switchOutputDevice(deviceId: string) {
  setPreferredOutput(deviceId);
  for (const element of audioElements.values()) await applySink(element, deviceId);
  toast('Speaker changed.', 'info');
}

export function leaveVoice(notifyServer = true, silent = false) {
  clearConnectTimer();
  connectedPeers.clear();
  setHealth({ failed: false, reason: null, retrying: false });
  // Also bump while a microphone prompt is pending (channelId is still null).
  roomEpoch += 1;
  if (channelId && !silent) playSound('leave');
  if (channelId && notifyServer) send({ type: 'voice:leave', channelId });
  for (const remoteId of [...peers.keys()]) onRemoteLeft(remoteId);
  for (const timer of reconnectTimers.values()) window.clearTimeout(timer);
  reconnectTimers.clear();
  reconnectAttempts.clear();
  if (screenStream) {
    for (const track of screenStream.getTracks()) track.stop();
    screenStream = null;
    changedScreens();
  }
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = null;
  }
  remoteCams.clear();
  remoteVideoKind.clear();
  changedCameras();
  stopGate();
  if (rawStream) {
    for (const track of rawStream.getTracks()) track.stop();
    rawStream = null;
  }
  if (localStream) {
    for (const track of localStream.getTracks()) track.stop();
    localStream = null;
  }
  analysers.clear();
  speakingState.clear();
  stopSpeakingLoop();
  selfLevelSmooth = 0;
  publishSelfLevel(0);
  if (audioContextRef.ctx && audioContextRef.ctx.state !== 'closed') {
    void audioContextRef.ctx.close().catch(() => undefined);
    audioContextRef.ctx = null;
  }
  const leftRoom = channelId;
  const selfId = store.get().user?.id;
  channelId = null;
  muted = false;
  deafened = false;
  if (leftRoom && selfId) {
    store.set((state) => ({
      voiceRooms: {
        ...state.voiceRooms,
        [leftRoom]: (state.voiceRooms[leftRoom] ?? []).filter((entry) => entry.userId !== selfId),
      },
    }));
  }
  setVoiceState({
    channelId: null,
    peers: [],
    connecting: false,
    muted: false,
    deafened: false,
    speaking: {},
    connectedAt: null,
  });
}
