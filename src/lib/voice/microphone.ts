import { attachAnalyser } from './audio';
import { NOISE_GATE_KEY } from './preferences';
import { state } from './state';

let gateRef: { ctx: AudioContext; timer: number } | null = null;

/**
 * The microphone with a noise gate in front of it: a high pass filter, a gentle
 * compressor and a gain that drops to near silence between words.
 */
export function buildGatedStream(source: MediaStream): MediaStream | null {
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    let ctx: AudioContext;
    try {
      ctx = new Ctor({ latencyHint: 'interactive', sampleRate: 48_000 });
    } catch {
      ctx = new Ctor({ latencyHint: 'interactive' });
    }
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
    try {
      destination.channelCount = 1;
      destination.channelCountMode = 'explicit';
    } catch {
      /* keep the browser default channel count */
    }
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
      gain.gain.setTargetAtTime(loud ? 1 : 0.15, now, 0.03);
    }, 30);

    gateRef = { ctx, timer };
    return destination.stream;
  } catch {
    return null;
  }
}

export function stopGate() {
  if (!gateRef) return;
  window.clearInterval(gateRef.timer);
  void gateRef.ctx.close().catch(() => undefined);
  gateRef = null;
}

export function swapMicTracks(track: MediaStreamTrack | undefined) {
  if (!track) return;
  track.enabled = !state.muted && !state.deafened;
  for (const pc of state.peers.values()) {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind === 'audio') void sender.replaceTrack(track).catch(() => undefined);
    }
  }
  state.localStream = new MediaStream([track]);
  attachAnalyser('self', state.localStream);
}

/** Turns the gate on or off in the running call, without a new microphone. */
export function setNoiseGate(on: boolean) {
  try {
    localStorage.setItem(NOISE_GATE_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode is fine */
  }
  if (!state.rawStream || !state.channelId) return;
  if (!on) {
    stopGate();
    swapMicTracks(state.rawStream.getAudioTracks()[0]);
    return;
  }
  const gated = buildGatedStream(state.rawStream);
  const track = gated?.getAudioTracks()[0];
  if (track) swapMicTracks(track);
}

