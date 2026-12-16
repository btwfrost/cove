// Socket lifecycle: connect, reconnects, pings and the shared send helper.
import { store } from '../store';
import {
  initVoice,
  joinVoice,
  leaveVoice,
  voiceChannelId,
  voiceRoomEpoch,
} from '../voice';
import { dispatch } from './events';
import { resync } from './session';
import { connectionState as state } from './state';

export function send(payload: Record<string, unknown>) {
  if (state.socket && state.socket.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(payload));
  }
}

function url() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}/ws`;
}

/** Tries at once instead of waiting for the backoff timer. */
function reconnectNow() {
  if (!state.started) return;
  if (
    state.socket &&
    (state.socket.readyState === WebSocket.OPEN ||
      state.socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  if (state.timer) {
    window.clearTimeout(state.timer);
    state.timer = null;
  }
  state.attempts = 0;
  connect();
}

export function startSocket() {
  if (state.started) return;
  state.started = true;
  initVoice(send);
  // A tab that wakes up, or a network that comes back, should not wait for the
  // backoff timer to finish.
  window.addEventListener('online', reconnectNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnectNow();
  });
  connect();
}

export function stopSocket() {
  state.started = false;
  state.interruptedVoice = null;
  if (state.timer) window.clearTimeout(state.timer);
  state.timer = null;
  if (state.socket) {
    state.socket.onclose = null;
    state.socket.close();
    state.socket = null;
  }
  leaveVoice(false);
}

function connect() {
  if (!state.started) return;
  store.set({ socketState: 'connecting' });
  state.socket = new WebSocket(url());

  state.socket.onopen = () => {
    const wasOffline = state.attempts > 0;
    state.attempts = 0;
    store.set({ socketState: 'open' });
    const user = store.get().user;
    if (user) send({ type: 'status', status: user.status });
    if (wasOffline) {
      if (
        state.interruptedVoice &&
        Date.now() - state.interruptedVoice.at < 15_000 &&
        state.interruptedVoice.epoch === voiceRoomEpoch() &&
        !voiceChannelId()
      ) {
        const room = state.interruptedVoice.channelId;
        state.interruptedVoice = null;
        void joinVoice(room);
      } else {
        state.interruptedVoice = null;
      }
      void resync();
    }
    if (state.pingTimer) window.clearInterval(state.pingTimer);
    state.pingTimer = window.setInterval(() => {
      state.pingSentAt = performance.now();
      send({ type: 'ping' });
    }, 8000);
  };

  state.socket.onmessage = (event) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    dispatch(parsed as Record<string, unknown>);
  };

  state.socket.onclose = (event) => {
    store.set({ socketState: 'closed', ping: null });
    if (state.pingTimer) window.clearInterval(state.pingTimer);
    state.pingTimer = null;
    // A password recovery closes the old socket with this private code. Do not
    // reconnect with the deleted cookie: show the sign-in screen instead.
    if (event.code === 4401) {
      stopSocket();
      store.set({ phase: 'anon' });
      return;
    }
    if (!state.started) return;
    const room = voiceChannelId();
    // The server already removed us from the room. Keep the log quiet and
    // rejoin after the socket returns; 15 seconds is long enough for a normal
    // network handover and short enough not to rejoin a call that ended.
    leaveVoice(false, true);
    if (room) {
      state.interruptedVoice = { channelId: room, at: Date.now(), epoch: voiceRoomEpoch() };
    }
    state.attempts += 1;
    const delay = Math.min(1000 * 2 ** Math.min(state.attempts, 5), 15_000);
    state.timer = window.setTimeout(connect, delay);
  };

  state.socket.onerror = () => {
    /* handled by onclose */
  };
}
