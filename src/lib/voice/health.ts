import { state } from './state';
import type { VoiceHealth } from './types';

// A TURN password is temporary. Keeping the first answer for the life of the
// tab meant a call made hours later could try a dead relay and then stall on
// "connecting". Thirty minutes is shorter than every provider's lifetime.
const ICE_TTL_MS = 30 * 60_000;

export function voiceHealthSnapshot(): VoiceHealth {
  return state.health;
}

export function subscribeVoiceHealth(listener: () => void) {
  state.healthListeners.add(listener);
  return () => {
    state.healthListeners.delete(listener);
  };
}

export function setHealth(patch: Partial<VoiceHealth>) {
  state.health = { ...state.health, ...patch };
  for (const listener of state.healthListeners) listener();
}

export function connectReason(): string {
  return state.health.relay === 'on'
    ? 'The call could not connect. Try again, or ask the operator to check the relay.'
    : 'No direct path. A relay is needed.';
}

export function clearConnectTimer() {
  if (state.connectTimer !== null) {
    window.clearTimeout(state.connectTimer);
    state.connectTimer = null;
  }
}

/** After a join, give the peers 12 seconds to connect before saying so. */
export function scheduleConnectCheck() {
  if (state.connectTimer !== null || !state.channelId) return;
  state.connectTimer = window.setTimeout(() => {
    state.connectTimer = null;
    if (!state.channelId || state.peers.size === 0) return;
    if (state.connectedPeers.size > 0) return;
    setHealth({ failed: true, reason: connectReason() });
  }, 12_000);
}

export async function loadIceServers() {
  if (state.iceLoaded && Date.now() - state.iceLoadedAt < ICE_TTL_MS) return;
  try {
    const response = await fetch('/api/rtc-config', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`rtc-config ${response.status}`);
    const data = (await response.json()) as { iceServers?: RTCIceServer[]; provider?: string };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      state.iceServers = data.iceServers;
      state.iceLoadedAt = Date.now();
      state.iceLoaded = true;
    }
    if (typeof data.provider === 'string' && data.provider) {
      setHealth({
        relay: data.provider === 'cloudflare' || data.provider === 'turn' ? 'on' : 'off',
      });
    }
  } catch {
    // A temporary failure must not lock the tab to STUN forever.
    state.iceLoaded = false;
  }
}
