/**
 * A small, honest picture of the call itself: round trip, packet loss and
 * jitter from the browser's own WebRTC reports. It never guesses. A call with
 * no audio yet reads "checking", not "good".
 */
import { useSyncExternalStore } from 'react';

export type CallQualityLevel = 'checking' | 'good' | 'fair' | 'poor';

export type CallQuality = {
  level: CallQualityLevel;
  rttMs: number | null;
  lossPct: number | null;
  jitterMs: number | null;
};

const CHECKING: CallQuality = Object.freeze({
  level: 'checking',
  rttMs: null,
  lossPct: null,
  jitterMs: null,
});

export function qualityLevel(rttMs: number | null, lossPct: number | null): CallQualityLevel {
  if (rttMs === null && lossPct === null) return 'checking';
  if ((lossPct ?? 0) > 5 || (rttMs ?? 0) > 500) return 'poor';
  if ((lossPct ?? 0) > 2 || (rttMs ?? 0) > 250) return 'fair';
  return 'good';
}

const samples = new Map<string, CallQuality>();
const timers = new Map<string, number>();
const connections = new Map<string, RTCPeerConnection>();
const listeners = new Set<() => void>();
let overall: CallQuality = CHECKING;

function rank(level: CallQualityLevel): number {
  return level === 'poor' ? 3 : level === 'fair' ? 2 : level === 'good' ? 1 : 0;
}

function publish(): void {
  const real = [...samples.values()].filter((one) => one.level !== 'checking');
  overall = real.length
    ? real.reduce((worst, one) => (rank(one.level) > rank(worst.level) ? one : worst))
    : CHECKING;
  for (const listener of listeners) listener();
}

function set(peerId: string, quality: CallQuality): void {
  const before = samples.get(peerId);
  if (
    before &&
    before.level === quality.level &&
    before.rttMs === quality.rttMs &&
    before.lossPct === quality.lossPct &&
    before.jitterMs === quality.jitterMs
  ) {
    return;
  }
  samples.set(peerId, quality);
  publish();
}

async function sample(peerId: string, pc: RTCPeerConnection): Promise<void> {
  if (connections.get(peerId) !== pc) return;
  if (pc.connectionState !== 'connected') {
    set(peerId, CHECKING);
    return;
  }
  try {
    const stats = await pc.getStats();
    // A closed or replaced connection must not write a stale sample after the
    // await. The peer id may already belong to a new call.
    if (connections.get(peerId) !== pc) return;
    let rttMs: number | null = null;
    let lossPct: number | null = null;
    let jitterMs: number | null = null;
    stats.forEach((report) => {
      const item = report as RTCStats & {
        state?: string;
        kind?: string;
        mediaType?: string;
        currentRoundTripTime?: number;
        packetsReceived?: number;
        packetsLost?: number;
        jitter?: number;
      };
      if (
        item.type === 'candidate-pair' &&
        item.state === 'succeeded' &&
        typeof item.currentRoundTripTime === 'number'
      ) {
        rttMs = item.currentRoundTripTime * 1000;
      }
      if (
        item.type === 'inbound-rtp' &&
        (item.kind === 'audio' || item.mediaType === 'audio')
      ) {
        const received = Number(item.packetsReceived ?? 0);
        const lost = Number(item.packetsLost ?? 0);
        if (received + lost > 0) lossPct = (lost / (received + lost)) * 100;
        if (typeof item.jitter === 'number') jitterMs = item.jitter * 1000;
      }
    });
    set(peerId, {
      level: qualityLevel(rttMs, lossPct),
      rttMs,
      lossPct,
      jitterMs,
    });
  } catch {
    set(peerId, CHECKING);
  }
}

/** Starts reading one peer connection every three seconds. */
export function watchPeer(pc: RTCPeerConnection, peerId: string): void {
  unwatchPeer(peerId);
  connections.set(peerId, pc);
  const timer = window.setInterval(() => void sample(peerId, pc), 3000);
  timers.set(peerId, timer);
  void sample(peerId, pc);
}

/** Stops watching. Pass the connection to avoid clearing a newer call with
 * the same peer id after an old connection closes late. */
export function unwatchPeer(peerId: string, pc?: RTCPeerConnection): void {
  if (pc && connections.get(peerId) !== pc) return;
  const timer = timers.get(peerId);
  if (timer) window.clearInterval(timer);
  timers.delete(peerId);
  connections.delete(peerId);
  if (samples.delete(peerId)) publish();
}

export function qualityFor(peerId?: string | null): CallQuality {
  if (peerId) return samples.get(peerId) ?? CHECKING;
  return overall;
}

export function subscribeCallQuality(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCallQuality(peerId?: string | null): CallQuality {
  return useSyncExternalStore(
    subscribeCallQuality,
    () => qualityFor(peerId),
    () => CHECKING,
  );
}
