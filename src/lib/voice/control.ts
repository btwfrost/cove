import {
  applySink,
  preferredInput,
  setPreferredInput,
  setPreferredOutput,
} from '../audioDevices';
import { playSound } from '../sounds';
import { dismissDmCall, store, toast } from '../store';
import {
  attachAnalyser,
  clearAudioOnLeave,
  resetSelfLevel,
  startSpeakingLoop,
} from './audio';
import { clearConnectTimer, loadIceServers, scheduleConnectCheck, setHealth } from './health';
import { buildGatedStream, stopGate } from './microphone';
import { negotiate, onRemoteLeft } from './peers';
import {
  cleanupSfu,
  handleSfuStageRole,
  replaceSfuMicrophoneTrack,
} from './sfu';
import {
  browserNoiseSuppressionEnabled,
  HOLD_TO_TALK_KEY,
  holdToTalkEnabled,
  NOISE_SUPPRESSION_KEY,
  noiseGateEnabled,
} from './preferences';
import { setVoiceState, state } from './state';
import type { Send } from './types';
import { clearVideosOnLeave } from './video';

let roomEpoch = 0;
let pttHeld = false;
let playRetryInstalled = false;

/** Hold-to-talk keeps the mic closed until Space or the mic button is held. */
export function setHoldToTalk(on: boolean) {
  try {
    localStorage.setItem(HOLD_TO_TALK_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode is fine */
  }
  if (!on) {
    pttHeld = false;
    return;
  }
  pttHeld = false;
  if (state.channelId && !state.muted) setMuted(true, true);
}

export function setPushToTalk(held: boolean) {
  if (!holdToTalkEnabled() || held === pttHeld) return;
  pttHeld = held;
  if (held) {
    if (state.muted) setMuted(false, true);
  } else if (!state.muted) {
    setMuted(true, true);
  }
}

/** Changes the microphone constraint and reopens the mic when a call is live. */
export function setBrowserNoiseSuppression(on: boolean) {
  try {
    localStorage.setItem(NOISE_SUPPRESSION_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode is fine */
  }
  if (state.channelId) void switchMicrophone(preferredInput());
}

export function initVoice(sendFn: Send) {
  state.send = sendFn;
  // Load relay details before the first call click, so a slow lookup cannot
  // hold back the ring on the first call of a visit.
  void loadIceServers();
  // A tab that was hidden can have its audio context and its players paused.
  // Resume both when it comes back, without a new join.
  if (typeof document !== 'undefined' && !playRetryInstalled) {
    playRetryInstalled = true;
    const resume = () => {
      const ctx = state.audioContextRef.ctx;
      if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      for (const element of state.audioElements.values()) {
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
  return state.channelId;
}

export function voiceRoomEpoch() {
  return roomEpoch;
}

function isStageChannel(channelId: string) {
  for (const guild of store.get().guilds) {
    const channel = guild.channels.find((entry) => entry.id === channelId);
    if (channel) return channel.type === 'stage';
  }
  return false;
}

/** Marks the direct call this person started and is waiting to be answered. */
export function setCallDialing(dmId: string | null) {
  setVoiceState({ dialingDmId: dmId });
}

export async function joinVoice(targetChannelId: string) {
  if (state.channelId === targetChannelId) return;
  roomEpoch += 1;
  const dialingNow = store.get().voice.dialingDmId;
  if (dialingNow && targetChannelId !== `dm:${dialingNow}`) {
    setVoiceState({ dialingDmId: null });
  }
  const stageJoin = isStageChannel(targetChannelId);

  // Stop the ring and its 45-second timer before the mic prompt, not after the
  // server answers. A slow prompt must never hang up the call being joined.
  if (targetChannelId.startsWith('dm:')) {
    dismissDmCall(targetChannelId.slice(3));
    // A room we left earlier can still list its old members. The server sends
    // the current members in `voice:joined`; start from that truth so a new
    // call rings until someone really joins.
    store.set((snapshot) => ({
      voiceRooms: { ...snapshot.voiceRooms, [targetChannelId]: [] },
    }));
  }

  await loadIceServers();

  // Tell the room we are in that we left, before the next join is sent, so
  // nobody keeps a dead peer or sees us in two rooms at once.
  if (state.channelId) {
    state.send({ type: 'voice:leave', channelId: state.channelId });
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
      noiseSuppression: browserNoiseSuppressionEnabled(),
      autoGainControl: true,
      channelCount: 1,
      sampleRate: { ideal: 48_000 },
      deviceId: preferredInput() ? { ideal: preferredInput() } : undefined,
    },
    video: false,
  });
  const timeout = window.setTimeout(() => {
    timedOut = true;
    const message =
      'Still waiting for microphone permission. Allow the mic in your browser, then join again.';
    setVoiceState({ connecting: false, dialingDmId: null, error: message });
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
    setVoiceState({ connecting: false, dialingDmId: null, error: message });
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

  state.rawStream = stream;
  const gated = noiseGateEnabled() ? buildGatedStream(stream) : null;
  const micStream = gated ?? stream;
  state.localStream = micStream;
  state.channelId = targetChannelId;
  // A stage starts with the mic closed. The first joiner is made a speaker by
  // the server and unmutes in applyStageRole; everyone else starts listening.
  state.muted = stageJoin ? true : holdToTalkEnabled() && !pttHeld;
  state.deafened = false;
  const track = micStream.getAudioTracks()[0];
  if (track) track.enabled = !state.muted;
  attachAnalyser('self', micStream);
  startSpeakingLoop();
  if (state.muted) setVoiceState({ muted: true });

  state.send({
    type: 'voice:join',
    channelId: state.channelId,
    muted: state.muted,
    deafened: state.deafened,
  });
}

/** A stage promotion or move to the audience changes what this client sends. */
export function applyStageRole(role: 'speaker' | 'listener') {
  if (!state.channelId) return;
  if (role === 'speaker') {
    setMuted(false, true);
    toast('You are now a speaker.', 'success');
  } else {
    if (!state.muted) setMuted(true, true);
    toast('You moved to the audience.', 'info');
  }
  void handleSfuStageRole(role);
}

/** Raise or lower this listener's hand on a stage. */
export function setStageHand(raise: boolean) {
  if (!state.channelId) return;
  const userId = store.get().user?.id;
  if (!userId) return;
  const room = state.channelId;
  store.set((snapshot) => ({
    voiceRooms: {
      ...snapshot.voiceRooms,
      [room]: (snapshot.voiceRooms[room] ?? []).map((entry) =>
        entry.userId === userId
          ? { ...entry, handRaised: raise, handRaisedAt: raise ? Date.now() : null }
          : entry,
      ),
    },
  }));
  state.send({ type: 'voice:stage', channelId: room, action: 'hand', raise });
}

/** Moderator stage control: invite a listener to speak or move a speaker out. */
export function stageSpeakAction(
  channelId: string,
  action: 'invite' | 'audience',
  targetId: string,
) {
  state.send({ type: 'voice:stage', channelId, action, targetId });
}

function syncOwnEntry(nextMuted: boolean, nextDeafened: boolean) {
  if (!state.channelId) return;
  const room = state.channelId;
  const userId = store.get().user?.id;
  if (!userId) return;
  store.set((snapshot) => {
    const previous = (snapshot.voiceRooms[room] ?? []).find((entry) => entry.userId === userId);
    return {
      voiceRooms: {
        ...snapshot.voiceRooms,
        [room]: [
          ...(snapshot.voiceRooms[room] ?? []).filter((entry) => entry.userId !== userId),
          // Keep the stage role and raised hand; only mute and deafen change.
          { ...(previous ?? {}), userId, muted: nextMuted, deafened: nextDeafened },
        ],
      },
    };
  });
}

/**
 * Tries the call again after a failure: restarts ICE for each peer, or leaves
 * and rejoins the same room when no peer exists yet.
 */
export async function retryVoice() {
  if (state.health.retrying) return;
  setHealth({ retrying: true, failed: false, reason: null });
  const room = state.channelId;
  const list = [...state.peers.entries()];
  if (list.length) {
    for (const [remoteId, pc] of list) {
      state.reconnectAttempts.delete(remoteId);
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

export function setMuted(value: boolean, quiet = false) {
  const changed = state.muted !== value;
  state.muted = value;
  for (const stream of [state.localStream, state.rawStream]) {
    if (!stream) continue;
    for (const track of stream.getAudioTracks()) track.enabled = !value && !state.deafened;
  }
  setVoiceState({ muted: value });
  if (value) {
    // Drop the bar and the ring at once, without waiting for the next tick.
    resetSelfLevel();
  }
  syncOwnEntry(value, state.deafened);
  if (state.channelId) {
    state.send({
      type: 'voice:state',
      channelId: state.channelId,
      muted: value,
      deafened: state.deafened,
    });
  }
  if (changed && !quiet) playSound(value ? 'mute' : 'unmute');
}

export function setDeafened(value: boolean) {
  const changed = state.deafened !== value;
  state.deafened = value;
  for (const element of state.audioElements.values()) element.muted = value;
  for (const stream of [state.localStream, state.rawStream]) {
    if (!stream) continue;
    for (const track of stream.getAudioTracks()) track.enabled = !value && !state.muted;
  }
  setVoiceState({ deafened: value });
  if (changed) playSound(value ? 'deafen' : 'undeafen');
  if (value) {
    resetSelfLevel();
  }
  syncOwnEntry(value || state.muted, value);
  if (state.channelId) {
    state.send({
      type: 'voice:state',
      channelId: state.channelId,
      muted: value || state.muted,
      deafened: value,
    });
  }
}

export async function switchMicrophone(deviceId: string) {
  setPreferredInput(deviceId);
  if (!state.channelId) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: browserNoiseSuppressionEnabled(),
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
    track.enabled = !state.muted && !state.deafened;
    for (const pc of state.peers.values()) {
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === 'audio') await sender.replaceTrack(track).catch(() => undefined);
      }
    }
    for (const old of state.rawStream?.getTracks() ?? []) old.stop();
    for (const old of state.localStream?.getTracks() ?? []) old.stop();
    state.rawStream = stream;
    state.localStream = next;
    attachAnalyser('self', next);
    startSpeakingLoop();
    void replaceSfuMicrophoneTrack(track);
    toast('Microphone changed.', 'info');
  } catch {
    toast('Could not open that microphone. Rejoin the call and try again.', 'error');
  }
}

export async function switchOutputDevice(deviceId: string) {
  setPreferredOutput(deviceId);
  for (const element of state.audioElements.values()) await applySink(element, deviceId);
  toast('Speaker changed.', 'info');
}

export function leaveVoice(notifyServer = true, silent = false) {
  clearConnectTimer();
  cleanupSfu();
  state.connectedPeers.clear();
  setHealth({ failed: false, reason: null, retrying: false });
  // Also bump while a microphone prompt is pending (channelId is still null).
  roomEpoch += 1;
  if (state.channelId && !silent) playSound('leave');
  if (state.channelId && notifyServer) {
    state.send({ type: 'voice:leave', channelId: state.channelId });
  }
  for (const remoteId of [...state.peers.keys()]) onRemoteLeft(remoteId);
  for (const timer of state.reconnectTimers.values()) window.clearTimeout(timer);
  state.reconnectTimers.clear();
  state.reconnectAttempts.clear();
  clearVideosOnLeave();
  stopGate();
  if (state.rawStream) {
    for (const track of state.rawStream.getTracks()) track.stop();
    state.rawStream = null;
  }
  if (state.localStream) {
    for (const track of state.localStream.getTracks()) track.stop();
    state.localStream = null;
  }
  clearAudioOnLeave();
  if (state.audioContextRef.ctx && state.audioContextRef.ctx.state !== 'closed') {
    void state.audioContextRef.ctx.close().catch(() => undefined);
    state.audioContextRef.ctx = null;
  }
  const leftRoom = state.channelId;
  const selfId = store.get().user?.id;
  state.channelId = null;
  state.muted = false;
  state.deafened = false;
  if (leftRoom && selfId) {
    store.set((snapshot) => ({
      voiceRooms: {
        ...snapshot.voiceRooms,
        [leftRoom]: (snapshot.voiceRooms[leftRoom] ?? []).filter((entry) => entry.userId !== selfId),
      },
    }));
  }
  setVoiceState({
    channelId: null,
    peers: [],
    connecting: false,
    dialingDmId: null,
    muted: false,
    deafened: false,
    speaking: {},
    connectedAt: null,
    sfu: 'mesh',
  });
}
