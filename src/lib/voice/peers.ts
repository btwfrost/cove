import { unwatchPeer, watchPeer } from '../callQuality';
import { store } from '../store';
import { attachAnalyser, makeAudio, removeRemoteAudio, startSpeakingLoop } from './audio';
import { clearConnectTimer, connectReason, scheduleConnectCheck, setHealth } from './health';
import { applyVoiceBitrate } from './preferences';
import { setVoiceState, state } from './state';
import type { Signal, VideoRole } from './types';
import type { VoicePeer } from '../types';
import {
  announceVideo,
  dropRemoteVideo,
  hasVideoLines,
  hideRemoteVideo,
  hideRemoteVideoSignal,
  localVideo,
  placeRemoteVideo,
  refreshRemoteVideo,
  rememberRemoteVideoLine,
  setVideoLines,
  videoTrack,
} from './video';

export function createPeer(remoteId: string, initiator: boolean) {
  const existing = state.peers.get(remoteId);
  if (existing) return existing;
  const peerRoom = state.channelId;

  const pc = new RTCPeerConnection({ iceServers: state.iceServers });
  state.peers.set(remoteId, pc);
  watchPeer(pc, remoteId);

  pc.onicecandidate = (event) => {
    if (!state.channelId) return;
    state.send({
      type: 'rtc',
      to: remoteId,
      channelId: state.channelId,
      data: { kind: 'ice', candidate: event.candidate ? event.candidate.toJSON() : null },
    });
  };

  pc.ontrack = (event) => {
    // Some browsers leave streams empty for a track that was added later.
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    if (event.track.kind === 'video') {
      // The line number names the picture. Line 2 is the camera; every other
      // video line is a screen (old clients had only one video line).
      const role: VideoRole = event.transceiver.mid === '2' ? 'camera' : 'screen';
      rememberRemoteVideoLine(remoteId, role, stream);
      const show = () => {
        if (event.track.muted || event.track.readyState === 'ended') return;
        placeRemoteVideo(remoteId, role, stream);
      };
      // A line can exist before its picture does. The same track unmutes when
      // the sender swaps a real picture onto that line.
      event.track.addEventListener('unmute', show);
      event.track.addEventListener('mute', () => hideRemoteVideo(remoteId, role, stream));
      event.track.addEventListener('ended', () => hideRemoteVideo(remoteId, role, stream));
      show();
      return;
    }
    // While the SFU carries call audio, the mesh audio line stays for
    // fallback but must not play a second copy of anyone's voice.
    if (state.sfuActive) return;
    // A short jitter target keeps replies close to live; the browser still
    // grows it when packets arrive late on a bad network.
    try {
      event.receiver.jitterBufferTarget = 60;
    } catch {
      /* older browser: keep its default */
    }
    makeAudio(remoteId, stream);
    attachAnalyser(remoteId, stream);
    startSpeakingLoop();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      state.connectedPeers.add(remoteId);
      markRoomPeer(remoteId, peerRoom);
      clearReconnect(remoteId);
      state.reconnectAttempts.delete(remoteId);
      clearConnectTimer();
      setHealth({ failed: false, reason: null, retrying: false });
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === 'audio') void applyVoiceBitrate(sender);
      }
      return;
    }
    if (pc.connectionState === 'failed') {
      state.connectedPeers.delete(remoteId);
      if (state.connectedPeers.size === 0) setHealth({ failed: true, reason: connectReason() });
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
      state.connectedPeers.delete(remoteId);
      clearReconnect(remoteId);
      state.peers.delete(remoteId);
      unwatchPeer(remoteId, pc);
      dropRemoteVideo(remoteId);
      state.pendingIce.delete(remoteId);
      state.negotiations.delete(remoteId);
    }
  };

  if (initiator) {
    // The offerer puts the three lines in the offer. The answerer waits for
    // that offer and reuses the lines it creates, so the two sides agree on
    // the line count and every track has a slot.
    setupPeerMedia(pc, remoteId);
    negotiate(remoteId, pc);
  }
  return pc;
}

/**
 * One audio line, one screen line and one camera line. The order is fixed, so
 * line 1 is always the screen and line 2 is always the camera.
 */
function setupPeerMedia(pc: RTCPeerConnection, remoteId: string) {
  if (hasVideoLines(pc)) return;
  let lines = pc.getTransceivers();
  if (lines.length === 0) {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    lines = pc.getTransceivers();
  }
  if (lines.length !== 3) return;
  const [audioLine, screenLine, cameraLine] = lines;
  for (const line of lines) line.direction = 'sendrecv';
  setVideoLines(pc, screenLine, cameraLine);

  const audioTrack = state.sfuActive ? null : state.localStream?.getAudioTracks()[0];
  if (audioTrack && state.localStream) {
    void audioLine.sender.replaceTrack(audioTrack).catch(() => undefined);
    audioLine.sender.setStreams(state.localStream);
  } else if (state.sfuActive) {
    // The SFU sends our microphone; this line waits for a mesh fallback.
    void audioLine.sender.replaceTrack(null).catch(() => undefined);
  }
  for (const role of ['screen', 'camera'] as const) {
    const stream = localVideo(role);
    const track = videoTrack(stream);
    if (!stream || !track) continue;
    const line = role === 'screen' ? screenLine : cameraLine;
    void line.sender.replaceTrack(track).catch(() => undefined);
    line.sender.setStreams(stream);
    announceVideo(remoteId, role, stream, true);
  }
}

function clearReconnect(remoteId: string) {
  const timer = state.reconnectTimers.get(remoteId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    state.reconnectTimers.delete(remoteId);
  }
}

function scheduleReconnect(remoteId: string, pc: RTCPeerConnection, delay: number) {
  clearReconnect(remoteId);
  const attempt = (state.reconnectAttempts.get(remoteId) ?? 0) + 1;
  // A dead peer must not make the browser send offers forever. Six attempts
  // cover about half a minute of a bad handover.
  if (attempt > 6) return;
  state.reconnectAttempts.set(remoteId, attempt);
  const timer = window.setTimeout(() => {
    state.reconnectTimers.delete(remoteId);
    if (!state.channelId || state.peers.get(remoteId) !== pc) return;
    if (pc.connectionState === 'connected' || pc.connectionState === 'closed') return;
    // An ICE restart alone updates the local description but sends nothing.
    // The offer is what tells the other side to gather a new path too.
    negotiate(remoteId, pc, true);
    scheduleReconnect(remoteId, pc, 6_000);
  }, delay);
  state.reconnectTimers.set(remoteId, timer);
}

/** Sends one offer, after the offer already in flight for that peer. */
export function negotiate(remoteId: string, pc: RTCPeerConnection, iceRestart = false) {
  const previous = state.negotiations.get(remoteId) ?? Promise.resolve();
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
      if (!state.channelId) return;
      state.send({
        type: 'rtc',
        to: remoteId,
        channelId: state.channelId,
        data: { kind: 'offer', sdp: pc.localDescription },
      });
    } catch {
      /* the peer retries on the next change */
    }
  });
  state.negotiations.set(remoteId, next);
  void next.finally(() => {
    if (state.negotiations.get(remoteId) === next) state.negotiations.delete(remoteId);
  });
}

export function onServerJoined(
  peersInRoom: string[],
  seats?: VoicePeer[],
  ownStageRole?: 'speaker' | 'listener' | null,
) {
  if (!state.channelId) return;
  setVoiceState({
    connecting: false,
    channelId: state.channelId,
    peers: peersInRoom.map((userId) => ({ userId, muted: false, deafened: false })),
    connectedAt: Date.now(),
    sfu: 'mesh',
  });
  // The people already in the room do not send a second join event for us, so
  // seed the room list from the server snapshot. A caller who joins second can
  // then see that the other person is already there. Stage seats also carry
  // the speaker or listener role and any raised hand.
  const room = state.channelId;
  const selfId = store.get().user?.id;
  const stageSeats = Array.isArray(seats) ? seats : null;
  store.set((snapshot) => {
    const entries = new Map(
      (snapshot.voiceRooms[room] ?? []).map((entry) => [entry.userId, entry] as const),
    );
    if (stageSeats) {
      for (const seat of stageSeats) {
        entries.set(seat.userId, { ...(entries.get(seat.userId) ?? { userId: seat.userId }), ...seat });
      }
    } else {
      for (const remoteId of peersInRoom) {
        if (!entries.has(remoteId)) entries.set(remoteId, { userId: remoteId, muted: false, deafened: false });
      }
    }
    if (selfId) {
      entries.set(selfId, {
        ...(entries.get(selfId) ?? {}),
        userId: selfId,
        muted: state.muted,
        deafened: state.deafened,
        ...(ownStageRole !== undefined ? { stageRole: ownStageRole } : {}),
      });
    }
    return { voiceRooms: { ...snapshot.voiceRooms, [room]: [...entries.values()] } };
  });
  for (const remoteId of peersInRoom) {
    if (!state.peers.has(remoteId)) createPeer(remoteId, true);
  }
  const dialingId = store.get().voice.dialingDmId;
  if (dialingId && state.channelId === `dm:${dialingId}` && peersInRoom.length > 0) {
    // The server snapshot already has the other side: the call is answered.
    setVoiceState({ dialingDmId: null });
  }
  if (peersInRoom.length) scheduleConnectCheck();
}

/**
 * Adds a person to the current room list when the server said they are in the
 * room but the join event has not arrived. Pass the room that was current when
 * the peer connection started, so a late event cannot touch a newer call.
 */
function markRoomPeer(userId: string, room: string | null = state.channelId) {
  const snapshot = store.get();
  const selfId = snapshot.user?.id;
  if (!room || !userId || userId === selfId || state.channelId !== room) return;
  if (snapshot.voice.dialingDmId && room === `dm:${snapshot.voice.dialingDmId}`) {
    setVoiceState({ dialingDmId: null });
  }
  const current = snapshot.voiceRooms[room] ?? [];
  if (current.some((entry) => entry.userId === userId)) return;
  store.set((snapshot) => {
    const list = snapshot.voiceRooms[room] ?? [];
    if (list.some((entry) => entry.userId === userId)) return {};
    return {
      voiceRooms: {
        ...snapshot.voiceRooms,
        [room]: [...list, { userId, muted: false, deafened: false }],
      },
    };
  });
}

export function onRemoteJoined(remoteId: string) {
  if (!state.channelId) return;
  if (!state.peers.has(remoteId)) createPeer(remoteId, false);
  scheduleConnectCheck();
}

export function onRemoteLeft(remoteId: string) {
  const pc = state.peers.get(remoteId);
  if (pc) {
    pc.close();
    state.peers.delete(remoteId);
    unwatchPeer(remoteId, pc);
  } else {
    unwatchPeer(remoteId);
  }
  state.pendingIce.delete(remoteId);
  state.negotiations.delete(remoteId);
  clearReconnect(remoteId);
  state.reconnectAttempts.delete(remoteId);
  removeRemoteAudio(remoteId);
  dropRemoteVideo(remoteId);
}

export function handleSignal(from: string, data: Signal) {
  if (!state.channelId || !from) return;
  if (!data || typeof data !== 'object' || typeof data.kind !== 'string') return;

  if (data.kind === 'bye') {
    onRemoteLeft(from);
    return;
  }

  // The server only relays signals between people in the same room. An offer
  // or an answer from someone is proof that they joined, even when a voice:join
  // event was late or lost. Without this the caller's bar can stay on "Ringing…"
  // after the other side answered and the audio is already connected.
  if (data.kind === 'offer' || data.kind === 'answer') markRoomPeer(from);

  if (data.kind === 'screen') {
    if (data.sharing) refreshRemoteVideo(from, 'screen');
    else hideRemoteVideoSignal(from, 'screen');
    return;
  }

  if (data.kind === 'camera') {
    if (data.on) refreshRemoteVideo(from, 'camera');
    else hideRemoteVideoSignal(from, 'camera');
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
        // The offer made the transceivers. Bind our own tracks to those same
        // lines before the answer, or the offer has fewer lines than we send.
        setupPeerMedia(pc, from);
        const queued = state.pendingIce.get(from);
        if (queued) {
          for (const candidate of queued) await pc.addIceCandidate(candidate).catch(() => undefined);
          state.pendingIce.delete(from);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (!state.channelId) return;
        state.send({
          type: 'rtc',
          to: from,
          channelId: state.channelId,
          data: { kind: 'answer', sdp: pc.localDescription },
        });
      } catch {
        /* the offer is dropped; a new one is sent on the next join */
      }
    })();
    return;
  }

  if (data.kind === 'answer') {
    const pc = state.peers.get(from);
    if (!pc) return;
    void (async () => {
      try {
        await pc.setRemoteDescription(data.sdp);
        const queued = state.pendingIce.get(from);
        if (queued) {
          for (const candidate of queued) await pc.addIceCandidate(candidate).catch(() => undefined);
          state.pendingIce.delete(from);
        }
      } catch {
        /* ignore late answers */
      }
    })();
    return;
  }

  if (data.kind === 'ice') {
    if (!data.candidate) return;
    const pc = state.peers.get(from);
    if (!pc) return;
    if (!pc.remoteDescription) {
      const list = state.pendingIce.get(from) ?? [];
      list.push(data.candidate);
      state.pendingIce.set(from, list);
      return;
    }
    void pc.addIceCandidate(data.candidate).catch(() => undefined);
  }
}
