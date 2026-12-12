/**
 * Small synthesised sounds. No audio files, so nothing to download and no
 * licence to track: each sound is two short sine or triangle notes.
 */

export type SoundName =
  | 'join'
  | 'leave'
  | 'message'
  | 'dm'
  | 'mention'
  | 'friend'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'undeafen'
  | 'error';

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

    // A direct message is softer and lower than a channel message.
    case 'dm':
      note(context, t, 740, 0.09, 0.04, 'sine');
      note(context, t + 0.1, 622.25, 0.17, 0.035, 'sine');
      break;

    // Name called: a brighter pair.
    case 'mention':
      note(context, t, 880, 0.09, 0.05, 'triangle');
      note(context, t + 0.08, 1174.66, 0.14, 0.045, 'triangle');
      break;

    // A new friend request: three friendly rising notes.
    case 'friend':
      note(context, t, 523.25, 0.1, 0.045, 'triangle');
      note(context, t + 0.09, 659.25, 0.12, 0.045, 'triangle');
      note(context, t + 0.18, 880, 0.18, 0.04, 'triangle');
      break;

    // Microphone and headphone cues, short so they never cover a voice.
    case 'mute':
      note(context, t, 392, 0.08, 0.04, 'triangle');
      note(context, t + 0.06, 261.63, 0.12, 0.035, 'triangle');
      break;

    case 'unmute':
      note(context, t, 261.63, 0.08, 0.035, 'triangle');
      note(context, t + 0.06, 392, 0.12, 0.04, 'triangle');
      break;

    case 'deafen':
      note(context, t, 329.63, 0.1, 0.04, 'sine');
      note(context, t + 0.08, 220, 0.16, 0.04, 'sine');
      break;

    case 'undeafen':
      note(context, t, 220, 0.1, 0.04, 'sine');
      note(context, t + 0.08, 329.63, 0.16, 0.04, 'sine');
      break;

    case 'error':
      note(context, t, 196, 0.2, 0.05, 'sawtooth');
      break;
  }
}

/* --------------------------------------------------------------- call ringing */

let ringTimer: number | null = null;
let ringKind: 'incoming' | 'outgoing' | null = null;

/**
 * Starts a repeating ring. Incoming calls use a bright two-tone ring; an
 * outgoing call uses a softer ringback. Safe to call twice with the same kind.
 */
export function startRinging(kind: 'incoming' | 'outgoing') {
  if (!enabled) return;
  if (ringKind === kind && ringTimer !== null) return;
  stopRinging();
  ringKind = kind;

  const play = () => {
    if (!enabled) {
      stopRinging();
      return;
    }
    const context = audio();
    if (!context) return;
    const t = context.currentTime + 0.01;
    if (kind === 'incoming') {
      // A phone-like pair, repeated every two seconds.
      note(context, t, 659.25, 0.2, 0.055);
      note(context, t + 0.24, 523.25, 0.26, 0.05);
    } else {
      // Ringback is quieter and slower, so it does not cover a voice.
      note(context, t, 440, 0.16, 0.028);
      note(context, t + 0.2, 480, 0.16, 0.028);
    }
  };

  play();
  ringTimer = window.setInterval(play, kind === 'incoming' ? 2000 : 3000);
}

/** Stops a ring and clears its timer. Safe to call when nothing rings. */
export function stopRinging() {
  if (ringTimer !== null) {
    window.clearInterval(ringTimer);
    ringTimer = null;
  }
  ringKind = null;
}

/** Plays a sound only once the browser has been unlocked by a click or a key press. */
export function primeSounds() {
  const context = audio();
  if (context && context.state === 'suspended') void context.resume();
}

/**
 * Browsers start an audio context suspended until the page gets a gesture.
 * Prime it on the first click or key press, so a message that arrives later
 * still makes a sound. Safe to call more than once.
 */
export function initSounds() {
  if (typeof window === 'undefined') return;
  const unlock = () => {
    primeSounds();
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });
}
