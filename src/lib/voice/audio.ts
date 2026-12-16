import { applySink, preferredOutput } from '../audioDevices';
import { store } from '../store';
import { personVolume } from './preferences';
import { setVoiceState, state } from './state';

let audioHost: HTMLDivElement | null = null;
let analyserTimer: number | null = null;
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

export function publishSelfLevel(next: number) {
  if (Math.abs(next - selfLevel) < 0.008) return;
  selfLevel = next;
  for (const listener of selfLevelListeners) listener();
}

export function resetSelfLevel() {
  selfLevelSmooth = 0;
  publishSelfLevel(0);
}

export function attachAnalyser(key: string, stream: MediaStream) {
  try {
    if (!state.audioContextRef.ctx) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      state.audioContextRef.ctx = new Ctor();
    }
    const ctx = state.audioContextRef.ctx;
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

export function startSpeakingLoop() {
  if (analyserTimer !== null) return;
  const buffer = new Uint8Array(512);
  analyserTimer = window.setInterval(() => {
    let changed = false;
    const selfId = store.get().user?.id ?? null;
    const silent = state.muted || state.deafened;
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

export function stopSpeakingLoop() {
  if (analyserTimer !== null) {
    window.clearInterval(analyserTimer);
    analyserTimer = null;
  }
}

export function makeAudio(remoteId: string, stream: MediaStream) {
  let element = state.audioElements.get(remoteId);
  if (!element) {
    element = document.createElement('audio');
    element.autoplay = true;
    element.setAttribute('playsinline', 'true');
    element.style.display = 'none';
    state.audioElements.set(remoteId, element);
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
  element.muted = state.deafened;
  element.volume = personVolume(remoteId);
  void applySink(element, preferredOutput());
  void element.play().catch(() => {
    // Autoplay can be blocked after a tab switch. The next click or key press
    // resumes every player, not just the one that failed.
    const retry = () => {
      for (const player of state.audioElements.values()) void player.play().catch(() => undefined);
    };
    window.addEventListener('pointerdown', retry, { once: true, passive: true });
    window.addEventListener('keydown', retry, { once: true });
  });
}

export function removeRemoteAudio(remoteId: string) {
  const element = state.audioElements.get(remoteId);
  if (element) {
    element.srcObject = null;
    element.remove();
    state.audioElements.delete(remoteId);
  }
  analysers.delete(remoteId);
  speakingState.delete(remoteId);
}

export function clearAudioOnLeave() {
  analysers.clear();
  speakingState.clear();
  stopSpeakingLoop();
  resetSelfLevel();
}
