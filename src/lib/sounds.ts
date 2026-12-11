/**
 * Small synthesised sounds. No audio files, so nothing to download and no
 * licence to track: each sound is two short sine or triangle notes.
 */

export type SoundName = 'join' | 'leave' | 'message' | 'mention' | 'error';

const KEY = 'cove:sounds';

function read(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

let enabled = read();
let ctx: AudioContext | null = null;

export function soundsEnabled(): boolean {
  return enabled;
}

export function setSoundsEnabled(next: boolean) {
  enabled = next;
  try {
    localStorage.setItem(KEY, next ? 'on' : 'off');
  } catch {
    /* private mode: the choice lasts for this visit */
  }
}

function audio(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!ctx) ctx = new Ctor();
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

function note(
  context: AudioContext,
  at: number,
  frequency: number,
  duration: number,
  gain: number,
  type: OscillatorType = 'sine',
) {
  const osc = context.createOscillator();
  const amp = context.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, at);
  amp.gain.setValueAtTime(0, at);
  amp.gain.linearRampToValueAtTime(gain, at + 0.012);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  osc.connect(amp).connect(context.destination);
  osc.start(at);
  osc.stop(at + duration + 0.03);
}

/** Plays one sound. Silently does nothing when sounds are off or audio is blocked. */
export function playSound(name: SoundName) {
  if (!enabled) return;
  const context = audio();
  if (!context) return;
  const t = context.currentTime + 0.01;

  switch (name) {
    // Two rising notes, like a door opening.
    case 'join':
      note(context, t, 523.25, 0.16, 0.055);
      note(context, t + 0.09, 783.99, 0.24, 0.05);
      note(context, t + 0.09, 1567.98, 0.18, 0.012);
      break;

    // Two falling notes.
    case 'leave':
      note(context, t, 659.25, 0.14, 0.045);
      note(context, t + 0.09, 392.0, 0.24, 0.045);
      break;

    // One soft tick.
    case 'message':
      note(context, t, 880, 0.07, 0.028, 'triangle');
      break;

    // Name called: a brighter pair.
    case 'mention':
      note(context, t, 880, 0.09, 0.05, 'triangle');
      note(context, t + 0.08, 1174.66, 0.14, 0.045, 'triangle');
      break;

    case 'error':
      note(context, t, 196, 0.2, 0.05, 'sawtooth');
      break;
  }
}

/** Plays a sound only once the browser has been unlocked by a click or a key press. */
export function primeSounds() {
  const context = audio();
  if (context && context.state === 'suspended') void context.resume();
}
