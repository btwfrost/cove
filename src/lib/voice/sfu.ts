// Optional LiveKit SFU audio transport.
//
// Server voice and stage rooms ask POST /api/channels/:id/voice/sfu-token for a
// two-hour join token. When the server has an SFU configured the client loads
// the locally bundled LiveKit SDK, connects, and carries call audio through the
// SFU. The mesh peer connections stay up for camera and screen share; while the
// SFU is active their audio senders are cleared and their audio tracks are not
// played. If the SFU is disabled or anything fails, nothing changes and mesh
// audio keeps working. If the SFU drops mid-call, mesh audio is restored.
//
// LiveKit is loaded from /livekit-client.js (the same UMD bundle the Rust web
// client serves) so the production build needs no extra npm dependency.
import { store } from '../store';
import { attachAnalyser, makeAudio, removeRemoteAudio, startSpeakingLoop } from './audio';
import { clearConnectTimer, setHealth } from './health';
import { applyVoiceBitrate, voiceBitrate } from './preferences';
import { setVoiceState, state } from './state';

interface LivekitTrack {
  mediaStreamTrack?: MediaStreamTrack;
  sid?: string;
}
interface LivekitPublication {
  trackSid?: string;
  track?: unknown;
}
interface LivekitParticipant {
  identity?: string;
}
interface LivekitPublishOptions {
  audioPreset: { maxBitrate: number; priority: 'high' };
  dtx: boolean;
  red: boolean;
  forceStereo: boolean;
}
interface LivekitLocalParticipant {
  publishTrack?: (
    track: MediaStreamTrack,
    options?: LivekitPublishOptions,
  ) => Promise<LivekitPublication | undefined>;
  unpublishTrack?: (target: unknown, stopOnUnpublish?: boolean) => Promise<void>;
}
interface LivekitRoom {
  connect: (url: string, token: string) => Promise<void>;
  disconnect: () => Promise<void> | void;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeAllListeners?: () => unknown;
  localParticipant?: LivekitLocalParticipant;
}
interface LivekitSdk {
  Room: new () => LivekitRoom;
}
interface SfuTokenReply {
  enabled?: boolean;
  token?: string;
  url?: string;
  canPublish?: boolean;
}
declare global {
  interface Window {
    LivekitClient?: LivekitSdk;
  }
}

const liveTracks = new Map<string, Map<string, MediaStreamTrack>>();
let currentRoom: LivekitRoom | null = null;
let localPublication: LivekitPublication | null = null;
let localPublishedTrack: MediaStreamTrack | null = null;
let sfuCanPublish = false;
let attemptId = 0;
let sdkLoader: Promise<LivekitSdk> | null = null;
// Mesh audio switches run one at a time so a disconnect during the SFU handoff
// cannot overlap its restore with a half-finished disable and leave mesh muted.
let meshSwitch: Promise<void> = Promise.resolve();

function queueMeshSwitch(task: () => Promise<void>): Promise<void> {
  const next = meshSwitch.then(task, task);
  meshSwitch = next.catch(() => undefined);
  return next;
}

/** Clear mono voice with redundant audio, without silence gaps between words. */
function voicePublishOptions(): LivekitPublishOptions {
  return {
    audioPreset: { maxBitrate: voiceBitrate() * 1000, priority: 'high' },
    dtx: false,
    red: true,
    forceStereo: false,
  };
}

function serverVoiceKind(channelId: string): 'voice' | 'stage' | null {
  for (const guild of store.get().guilds) {
    const channel = guild.channels.find((entry) => entry.id === channelId);
    if (channel) return channel.type === 'voice' || channel.type === 'stage' ? channel.type : null;
  }
  return null;
}

/** The token endpoint for a server room, DM/group call or hangout call. */
function sfuTokenEndpoint(channelId: string): string | null {
  if (channelId.startsWith('dm:')) {
    const id = channelId.slice(3);
    return id ? `/api/dms/${encodeURIComponent(id)}/call/sfu-token` : null;
  }
  if (channelId.startsWith('hangout:')) {
    const id = channelId.slice(8);
    return id ? `/api/hangouts/${encodeURIComponent(id)}/call/sfu-token` : null;
  }
  if (!serverVoiceKind(channelId)) return null;
  return `/api/channels/${encodeURIComponent(channelId)}/voice/sfu-token`;
}

function setStatus(status: 'mesh' | 'checking' | 'connected') {
  if (store.get().voice.sfu !== status) setVoiceState({ sfu: status });
}

function ensureLivekitClient(): Promise<LivekitSdk> {
  if (window.LivekitClient?.Room) return Promise.resolve(window.LivekitClient);
  if (sdkLoader) return sdkLoader;
  sdkLoader = new Promise<LivekitSdk>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/livekit-client.js';
    script.async = true;
    script.onload = () => {
      if (window.LivekitClient?.Room) {
        resolve(window.LivekitClient);
        return;
      }
      sdkLoader = null;
      reject(new Error('LiveKit SDK did not initialize.'));
    };
    script.onerror = () => {
      sdkLoader = null;
      script.remove();
      reject(new Error('Could not load the LiveKit SDK.'));
    };
    document.head.append(script);
  });
  return sdkLoader;
}

function syncLivekitAudio(peerId: string) {
  const tracks = liveTracks.get(peerId);
  if (!tracks || tracks.size === 0) return;
  const stream = new MediaStream([...tracks.values()]);
  makeAudio(peerId, stream);
  attachAnalyser(peerId, stream);
  startSpeakingLoop();
}

function clearLivekitAudio() {
  for (const peerId of [...liveTracks.keys()]) removeRemoteAudio(peerId);
  liveTracks.clear();
}

function disconnectRoom(room: LivekitRoom) {
  try {
    room.removeAllListeners?.();
  } catch {
    /* already clean */
  }
  try {
    void Promise.resolve(room.disconnect()).catch(() => undefined);
  } catch {
    /* already closed */
  }
}

async function unpublishLocal(room: LivekitRoom) {
  const target = localPublication?.track ?? localPublication ?? localPublishedTrack;
  localPublication = null;
  localPublishedTrack = null;
  if (!target || !room.localParticipant?.unpublishTrack) return;
  try {
    await room.localParticipant.unpublishTrack(target, false);
  } catch {
    /* the publication may already be gone with the room */
  }
}

function audioLineOf(pc: RTCPeerConnection): RTCRtpTransceiver | null {
  const lines = pc.getTransceivers();
  return (
    lines.find(
      (line) => line.receiver?.track?.kind === 'audio' || line.sender?.track?.kind === 'audio',
    ) ??
    lines[0] ??
    null
  );
}

/** Stops mesh audio sends and removes mesh playback while the SFU carries audio. */
async function disableMeshAudio() {
  for (const pc of state.peers.values()) {
    const line = audioLineOf(pc);
    if (!line) continue;
    try {
      await line.sender.replaceTrack(null);
    } catch {
      /* the line may be closing */
    }
  }
  for (const peerId of [...state.audioElements.keys()]) removeRemoteAudio(peerId);
}

/** Turns mesh audio back on after the SFU drops or a fallback is needed. */
async function restoreMeshAudio() {
  for (const peerId of [...state.audioElements.keys()]) removeRemoteAudio(peerId);
  const localTrack = state.localStream?.getAudioTracks()[0] ?? null;
  for (const [remoteId, pc] of state.peers) {
    const line = audioLineOf(pc);
    if (!line) continue;
    if (localTrack && state.localStream) {
      try {
        await line.sender.replaceTrack(localTrack);
        line.sender.setStreams(state.localStream);
        void applyVoiceBitrate(line.sender);
      } catch {
        /* a later offer can attach it again */
      }
    }
    const remoteTrack = line.receiver?.track;
    if (remoteTrack && remoteTrack.readyState !== 'ended') {
      const stream = new MediaStream([remoteTrack]);
      makeAudio(remoteId, stream);
      attachAnalyser(remoteId, stream);
    }
  }
  startSpeakingLoop();
}

async function publishLocal(room: LivekitRoom): Promise<boolean> {
  const track = state.localStream?.getAudioTracks()[0];
  const participant = room.localParticipant;
  if (!track || !participant?.publishTrack) return false;
  try {
    const result = await participant.publishTrack(track, voicePublishOptions());
    localPublication = result ?? null;
    localPublishedTrack = track;
    return true;
  } catch {
    return false;
  }
}

/** Drops the SFU and resumes mesh audio for a call that is still live. */
async function fallbackRoom(room: LivekitRoom) {
  if (currentRoom !== room) return;
  currentRoom = null;
  localPublication = null;
  localPublishedTrack = null;
  sfuCanPublish = false;
  state.sfuActive = false;
  disconnectRoom(room);
  clearLivekitAudio();
  setStatus('mesh');
  await queueMeshSwitch(restoreMeshAudio);
}

async function handleRoomDisconnected(room: LivekitRoom) {
  if (currentRoom !== room) return;
  const wasActive = state.sfuActive;
  currentRoom = null;
  localPublication = null;
  localPublishedTrack = null;
  sfuCanPublish = false;
  state.sfuActive = false;
  clearLivekitAudio();
  setStatus('mesh');
  if (wasActive) {
    await queueMeshSwitch(restoreMeshAudio);
  }
}

function stopSfu(restoreMesh: boolean) {
  attemptId += 1;
  const room = currentRoom;
  const wasActive = state.sfuActive;
  currentRoom = null;
  localPublication = null;
  localPublishedTrack = null;
  sfuCanPublish = false;
  state.sfuActive = false;
  if (room) disconnectRoom(room);
  clearLivekitAudio();
  setStatus('mesh');
  if (restoreMesh && wasActive) {
    void queueMeshSwitch(restoreMeshAudio);
  }
}

/** Called when leaving a room or when the socket drops. */
export function cleanupSfu() {
  stopSfu(false);
}

async function restartSfu() {
  const channelId = state.channelId;
  if (!channelId) return;
  const wasActive = state.sfuActive;
  stopSfu(false);
  await startSfuForCurrentRoom();
  if (wasActive && !state.sfuActive && state.channelId === channelId) {
    await queueMeshSwitch(restoreMeshAudio);
  }
}

/** Starts the optional SFU for the voice, stage, DM, group or hangout call we just joined. */
export async function startSfuForCurrentRoom(): Promise<void> {
  const channelId = state.channelId;
  if (!channelId) return;
  const endpoint = sfuTokenEndpoint(channelId);
  if (!endpoint) return;
  const direct = channelId.startsWith('dm:') || channelId.startsWith('hangout:');

  // Cancel an older join attempt and clear any previous SFU room.
  stopSfu(false);
  const attempt = ++attemptId;
  if (!direct) setStatus('checking');

  let data: SfuTokenReply | null = null;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (response.ok) data = (await response.json()) as SfuTokenReply;
  } catch {
    data = null;
  }
  if (attempt !== attemptId || state.channelId !== channelId) return;
  if (!data?.enabled || !data.token || !data.url) {
    // Direct calls keep the mesh path when SFU_DM is off or the SFU is down.
    setStatus('mesh');
    return;
  }

  let sdk: LivekitSdk;
  try {
    sdk = await ensureLivekitClient();
  } catch {
    if (attempt === attemptId && state.channelId === channelId) setStatus('mesh');
    return;
  }
  if (attempt !== attemptId || state.channelId !== channelId) return;

  const room = new sdk.Room();
  const selfId = store.get().user?.id ?? '';
  const rememberTrack = (trackRaw: unknown, publicationRaw: unknown, participantRaw: unknown) => {
    const track = trackRaw as LivekitTrack | null;
    const media = track?.mediaStreamTrack;
    if (!media || media.kind !== 'audio') return;
    const participant = participantRaw as LivekitParticipant | null;
    const peerId = String(participant?.identity ?? '');
    if (!peerId || peerId === selfId) return;
    const publication = publicationRaw as LivekitPublication | null;
    const key = String(
      publication?.trackSid ?? track?.sid ?? `${peerId}-${liveTracks.get(peerId)?.size ?? 0}`,
    );
    let map = liveTracks.get(peerId);
    if (!map) {
      map = new Map();
      liveTracks.set(peerId, map);
    }
    map.set(key, media);
    if (state.sfuActive && currentRoom === room) syncLivekitAudio(peerId);
  };
  const dropTrack = (trackRaw: unknown, publicationRaw: unknown, participantRaw: unknown) => {
    const participant = participantRaw as LivekitParticipant | null;
    const peerId = String(participant?.identity ?? '');
    if (!peerId) return;
    const map = liveTracks.get(peerId);
    if (!map) return;
    const track = trackRaw as LivekitTrack | null;
    const publication = publicationRaw as LivekitPublication | null;
    const key = String(publication?.trackSid ?? track?.sid ?? '');
    if (key) map.delete(key);
    if (track?.mediaStreamTrack) {
      for (const [trackKey, value] of map) {
        if (value === track.mediaStreamTrack) map.delete(trackKey);
      }
    }
    if (map.size === 0) {
      liveTracks.delete(peerId);
      removeRemoteAudio(peerId);
    } else if (state.sfuActive && currentRoom === room) {
      syncLivekitAudio(peerId);
    }
  };
  const leavePeer = (participantRaw: unknown) => {
    const participant = participantRaw as LivekitParticipant | null;
    const identity = String(participant?.identity ?? '');
    if (!identity) return;
    liveTracks.delete(identity);
    removeRemoteAudio(identity);
  };
  let roomGone = false;
  room.on('trackSubscribed', rememberTrack);
  room.on('trackUnsubscribed', dropTrack);
  room.on('participantDisconnected', leavePeer);
  room.on('disconnected', () => {
    roomGone = true;
    void handleRoomDisconnected(room);
  });

  try {
    await room.connect(data.url, data.token);
  } catch {
    disconnectRoom(room);
    if (attempt === attemptId && state.channelId === channelId) setStatus('mesh');
    return;
  }
  if (roomGone || attempt !== attemptId || state.channelId !== channelId) {
    disconnectRoom(room);
    clearLivekitAudio();
    return;
  }

  currentRoom = room;
  sfuCanPublish = Boolean(data.canPublish);
  if (sfuCanPublish) {
    const published = await publishLocal(room);
    if (attempt !== attemptId || state.channelId !== channelId) {
      if (currentRoom === room) {
        await fallbackRoom(room);
      } else {
        disconnectRoom(room);
      }
      return;
    }
    if (currentRoom !== room) return;
    if (!published) {
      await fallbackRoom(room);
      return;
    }
  }

  if (roomGone || currentRoom !== room || attempt !== attemptId || state.channelId !== channelId) {
    if (currentRoom === room) await fallbackRoom(room);
    return;
  }
  state.sfuActive = true;
  setStatus('connected');
  await queueMeshSwitch(disableMeshAudio);
  if (
    roomGone ||
    currentRoom !== room ||
    attempt !== attemptId ||
    state.channelId !== channelId ||
    !state.sfuActive
  ) {
    return;
  }
  for (const peerId of [...liveTracks.keys()]) syncLivekitAudio(peerId);
  startSpeakingLoop();
  clearConnectTimer();
  setHealth({ failed: false, reason: null, retrying: false });
}

/** Follows a stage promotion or move to the audience. */
export async function handleSfuStageRole(role: 'speaker' | 'listener'): Promise<void> {
  const room = currentRoom;
  if (!room || !state.sfuActive) return;
  if (role === 'listener') {
    sfuCanPublish = false;
    await unpublishLocal(room);
    return;
  }
  if (role === 'speaker' && !sfuCanPublish) {
    // The new token now seats us as a speaker, so reconnect to publish.
    await restartSfu();
  }
}

/** Republishes audio with the new quality after the setting changes during a call. */
export async function retuneSfuBitrate(): Promise<void> {
  const room = currentRoom;
  if (!room || !state.sfuActive || !sfuCanPublish || !localPublishedTrack) return;
  const track = state.localStream?.getAudioTracks()[0] ?? localPublishedTrack;
  const participant = room.localParticipant;
  if (!participant?.publishTrack) return;
  await unpublishLocal(room);
  if (currentRoom !== room || !state.sfuActive || !sfuCanPublish) return;
  try {
    const result = await participant.publishTrack(track, voicePublishOptions());
    if (currentRoom !== room) return;
    localPublication = result ?? null;
    localPublishedTrack = track;
  } catch {
    await fallbackRoom(room);
  }
}

/** Replaces the published microphone after a device switch. */
export async function replaceSfuMicrophoneTrack(track: MediaStreamTrack): Promise<void> {
  const room = currentRoom;
  if (!room || !state.sfuActive || !sfuCanPublish) return;
  await unpublishLocal(room);
  if (currentRoom !== room) return;
  const participant = room.localParticipant;
  if (!participant?.publishTrack) {
    await fallbackRoom(room);
    return;
  }
  try {
    const result = await participant.publishTrack(track, voicePublishOptions());
    if (currentRoom !== room) return;
    localPublication = result ?? null;
    localPublishedTrack = track;
  } catch {
    await fallbackRoom(room);
  }
}
