import { playSound } from './sounds';
import { store, toast } from './store';

type Send = (payload: Record<string, unknown>) => void;

type Signal =
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit | null }
  | { kind: 'bye' };

const FALLBACK_ICE: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

let iceServers: RTCIceServer[] = FALLBACK_ICE;
let iceLoaded = false;

async function loadIceServers() {
  if (iceLoaded) return;
  iceLoaded = true;
  try {
    const response = await fetch('/api/rtc-config', { credentials: 'same-origin' });
    if (!response.ok) return;
    const data = (await response.json()) as { iceServers?: RTCIceServer[] };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      iceServers = data.iceServers;
    }
  } catch {
    /* keep the public STUN servers */
  }
}

let send: Send = () => undefined;
let localStream: MediaStream | null = null;
let channelId: string | null = null;
let muted = false;
let deafened = false;
let analyserTimer: number | null = null;

const peers = new Map<string, RTCPeerConnection>();
const pendingIce = new Map<string, RTCIceCandidateInit[]>();
const audioElements = new Map<string, HTMLAudioElement>();
const audioContextRef: { ctx: AudioContext | null } = { ctx: null };
const analysers = new Map<string, AnalyserNode>();
const speakingState = new Map<string, boolean>();

export function initVoice(sendFn: Send) {
  send = sendFn;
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
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    analysers.set(key, analyser);
  } catch {
    /* audio level display is optional */
  }
}

function startSpeakingLoop() {
  if (analyserTimer !== null) return;
  const buffer = new Uint8Array(512);
  analyserTimer = window.setInterval(() => {
    let changed = false;
    for (const [key, analyser] of analysers) {
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const value = (buffer[i] - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / buffer.length);
      const loud = rms > 0.035;
      if (speakingState.get(key) !== loud) {
        speakingState.set(key, loud);
        changed = true;
      }
    }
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
    audioElements.set(remoteId, element);
  }
  element.srcObject = stream;
  element.muted = deafened;
  void element.play().catch(() => undefined);
}

function createPeer(remoteId: string, initiator: boolean) {
  const existing = peers.get(remoteId);
  if (existing) return existing;

  const pc = new RTCPeerConnection({ iceServers });
  peers.set(remoteId, pc);

  if (localStream) {
    for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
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
    const [stream] = event.streams;
    if (!stream) return;
    makeAudio(remoteId, stream);
    attachAnalyser(remoteId, stream);
    startSpeakingLoop();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      pc.restartIce();
    }
    if (pc.connectionState === 'closed') {
      peers.delete(remoteId);
    }
  };

  if (initiator) void makeOffer(remoteId, pc);
  return pc;
}

async function makeOffer(remoteId: string, pc: RTCPeerConnection) {
  try {
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    if (!channelId) return;
    send({ type: 'rtc', to: remoteId, channelId, data: { kind: 'offer', sdp: pc.localDescription } });
  } catch {
    /* retried when the peer connects */
  }
}

export async function joinVoice(targetChannelId: string) {
  if (channelId === targetChannelId) return;

  await loadIceServers();

  // Tell the room we are in that we left, before the next join is sent, so
  // nobody keeps a dead peer or sees us in two rooms at once.
  if (channelId) {
    send({ type: 'voice:leave', channelId });
    leaveVoice(false);
  }

  setVoiceState({ connecting: true, error: null, channelId: null, peers: [] });

  let stream: MediaStream;
  let timedOut = false;
  const request = navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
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
  if (timedOut) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }

  localStream = stream;
  channelId = targetChannelId;
  muted = false;
  deafened = false;
  const track = stream.getAudioTracks()[0];
  if (track) track.enabled = !muted;
  attachAnalyser('self', stream);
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
  setVoiceState({ connecting: false, channelId, peers: peersInRoom.map((userId) => ({ userId, muted: false, deafened: false })) });
  syncOwnEntry(muted, deafened);
  for (const remoteId of peersInRoom) {
    if (!peers.has(remoteId)) createPeer(remoteId, true);
  }
}

export function onRemoteJoined(remoteId: string) {
  if (!channelId) return;
  if (!peers.has(remoteId)) createPeer(remoteId, false);
}

export function onRemoteLeft(remoteId: string) {
  const pc = peers.get(remoteId);
  if (pc) {
    pc.close();
    peers.delete(remoteId);
  }
  pendingIce.delete(remoteId);
  const element = audioElements.get(remoteId);
  if (element) {
    element.srcObject = null;
    element.remove();
    audioElements.delete(remoteId);
  }
  analysers.delete(remoteId);
  speakingState.delete(remoteId);
}

export function handleSignal(from: string, data: Signal) {
  if (!channelId) return;

  if (data.kind === 'bye') {
    onRemoteLeft(from);
    return;
  }

  if (data.kind === 'offer') {
    const pc = createPeer(from, false);
    void (async () => {
      try {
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

export function setMuted(value: boolean) {
  muted = value;
  if (localStream) {
    for (const track of localStream.getAudioTracks()) track.enabled = !value && !deafened;
  }
  setVoiceState({ muted: value });
  syncOwnEntry(value, deafened);
  if (channelId) send({ type: 'voice:state', channelId, muted: value, deafened });
}

export function setDeafened(value: boolean) {
  deafened = value;
  for (const element of audioElements.values()) element.muted = value;
  if (localStream) {
    for (const track of localStream.getAudioTracks()) track.enabled = !value && !muted;
  }
  setVoiceState({ deafened: value });
  syncOwnEntry(value || muted, value);
  if (channelId) send({ type: 'voice:state', channelId, muted: value || muted, deafened: value });
}

export function leaveVoice(notifyServer = true) {
  if (channelId) playSound('leave');
  if (channelId && notifyServer) send({ type: 'voice:leave', channelId });
  for (const remoteId of [...peers.keys()]) onRemoteLeft(remoteId);
  if (localStream) {
    for (const track of localStream.getTracks()) track.stop();
    localStream = null;
  }
  analysers.clear();
  speakingState.clear();
  stopSpeakingLoop();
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
  setVoiceState({ channelId: null, peers: [], connecting: false, muted: false, deafened: false, speaking: {} });
}
