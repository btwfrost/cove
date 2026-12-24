import { store } from '../store';
import type { Send, VoiceHealth } from './types';

const FALLBACK_ICE: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

type VoiceState = ReturnType<typeof store.get>['voice'];

export function setVoiceState(patch: Partial<VoiceState>) {
  store.set((snapshot) => ({ voice: { ...snapshot.voice, ...patch } }));
}

/**
 * State shared by more than one voice module. Keeping it in one object means
 * every module reads and writes the same maps, streams, timers and listeners.
 */
export const state = {
  iceServers: FALLBACK_ICE as RTCIceServer[],
  iceLoaded: false,
  iceLoadedAt: 0,
  health: {
    relay: 'unknown',
    failed: false,
    reason: null,
    retrying: false,
  } as VoiceHealth,
  healthListeners: new Set<() => void>(),
  // A peer that reports `connected` is a working call. The set lets the 12s
  // check stay quiet when one of several peers is fine.
  connectedPeers: new Set<string>(),
  connectTimer: null as number | null,
  send: (() => undefined) as Send,
  localStream: null as MediaStream | null,
  rawStream: null as MediaStream | null,
  channelId: null as string | null,
  muted: false,
  deafened: false,
  /** True while the LiveKit SFU carries call audio; mesh lines stay for video. */
  sfuActive: false,
  peers: new Map<string, RTCPeerConnection>(),
  pendingIce: new Map<string, RTCIceCandidateInit[]>(),
  reconnectTimers: new Map<string, number>(),
  reconnectAttempts: new Map<string, number>(),
  // One offer at a time per peer. Adding a screen while an audio offer is still
  // in flight used to make createOffer throw and the share never appeared.
  negotiations: new Map<string, Promise<void>>(),
  audioElements: new Map<string, HTMLAudioElement>(),
  audioContextRef: { ctx: null as AudioContext | null },
};
