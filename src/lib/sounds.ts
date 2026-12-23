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

export const SOUND_LABELS: Record<SoundName, string> = {
  message: 'Channel message',
  dm: 'Direct message',
  mention: 'Mention',
  friend: 'Friend request',
  join: 'Someone joins voice',
  leave: 'Someone leaves voice',
  mute: 'Mute',
  unmute: 'Unmute',
  deafen: 'Deafen',
  undeafen: 'Undeafen',
  error: 'Error',
};

export const SOUND_ORDER: SoundName[] = [
  'message',
  'dm',
  'mention',
  'friend',
  'join',
  'leave',
  'mute',
  'unmute',
  'deafen',
  'undeafen',
  'error',
];

const KEY = 'cove:sounds';
const PREFS_KEY = 'cove:sound.preferences';

type Preferences = Partial<Record<SoundName, boolean>>;

function read(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

function readPreferences(): Preferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return {};
    const value = JSON.parse(raw) as Preferences;
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

let enabled = read();
let preferences: Preferences = readPreferences();
let ctx: AudioContext | null = null;
const enabledListeners = new Set<() => void>();

export function soundsEnabled(): boolean {
  return enabled;
}

/** Lets the call ringer start or stop when the sound switch changes. */
export function subscribeSounds(listener: () => void): () => void {
  enabledListeners.add(listener);
  return () => {
    enabledListeners.delete(listener);
  };
}

export function setSoundsEnabled(next: boolean) {
  enabled = next;
  if (!next) stopRinging();
  try {
    localStorage.setItem(KEY, next ? 'on' : 'off');
  } catch {
    /* private mode: the choice lasts for this visit */
  }
  for (const listener of enabledListeners) listener();
}

/** A single cue can be turned off without turning every cue off. */
export function soundEnabled(name: SoundName): boolean {
  return preferences[name] !== false;
}

export function setSoundEnabled(name: SoundName, next: boolean) {
  preferences = { ...preferences, [name]: next };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(preferences));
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
  destination: AudioNode = context.destination,
) {
  const osc = context.createOscillator();
  const amp = context.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, at);
  amp.gain.setValueAtTime(0, at);
  amp.gain.linearRampToValueAtTime(gain, at + 0.012);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  osc.connect(amp).connect(destination);
  osc.start(at);
  osc.stop(at + duration + 0.03);
}

function schedule(context: AudioContext, name: SoundName, t: number) {
  switch (name) {
    // Two rising notes, like a door opening.
    case 'join':
      note(context, t, 523.25, 0.16, 0.07);
      note(context, t + 0.09, 783.99, 0.24, 0.06);
      note(context, t + 0.09, 1567.98, 0.18, 0.014);
      break;

    // Two falling notes.
    case 'leave':
      note(context, t, 659.25, 0.14, 0.055);
      note(context, t + 0.09, 392.0, 0.24, 0.05);
      break;

    // One soft tick.
    case 'message':
      note(context, t, 880, 0.09, 0.045, 'triangle');
      break;

    // A direct message is softer and lower than a channel message.
    case 'dm':
      note(context, t, 740, 0.11, 0.055, 'sine');
      note(context, t + 0.1, 622.25, 0.2, 0.045, 'sine');
      break;

    // Name called: a brighter pair.
    case 'mention':
      note(context, t, 880, 0.11, 0.065, 'triangle');
      note(context, t + 0.08, 1174.66, 0.17, 0.055, 'triangle');
      break;

    // A new friend request: three friendly rising notes.
    case 'friend':
      note(context, t, 523.25, 0.1, 0.055, 'triangle');
      note(context, t + 0.09, 659.25, 0.12, 0.05, 'triangle');
      note(context, t + 0.18, 880, 0.2, 0.045, 'triangle');
      break;

    // Microphone and headphone cues, short so they never cover a voice.
    case 'mute':
      note(context, t, 392, 0.1, 0.07, 'triangle');
      note(context, t + 0.07, 261.63, 0.16, 0.06, 'triangle');
      break;

    case 'unmute':
      note(context, t, 261.63, 0.1, 0.06, 'triangle');
      note(context, t + 0.07, 392, 0.16, 0.07, 'triangle');
      break;

    case 'deafen':
      note(context, t, 329.63, 0.12, 0.07, 'sine');
      note(context, t + 0.09, 220, 0.2, 0.06, 'sine');
      break;

    case 'undeafen':
      note(context, t, 220, 0.12, 0.06, 'sine');
      note(context, t + 0.09, 329.63, 0.2, 0.07, 'sine');
      break;

    case 'error':
      note(context, t, 196, 0.24, 0.06, 'sawtooth');
      break;
  }
}

/**
 * Plays one sound. Silently does nothing when the cue or all sounds are off.
 * A suspended context is resumed first: a note scheduled while suspended can
 * be lost, which made the mute cue silent on a fresh page.
 */
export function playSound(name: SoundName, force = false) {
  if (!force && (!enabled || !soundEnabled(name))) return;
  const context = audio();
  if (!context) return;
  const start = () => schedule(context, name, context.currentTime + 0.01);
  if (context.state === 'suspended') void context.resume().then(start).catch(() => undefined);
  else start();
}

/** The settings test plays even when that cue is normally off. */
export function testSound(name: SoundName) {
  primeSounds();
  playSound(name, true);
}

/* --------------------------------------------------------------- call ringing */

let ringTimer: number | null = null;
let ringKind: 'incoming' | 'outgoing' | null = null;
let ringOutput: GainNode | null = null;
let ringGeneration = 0;

/**
 * Starts a repeating ring. Incoming calls use a bright two-tone ring; an
 * outgoing call uses a softer ringback. Safe to call twice with the same kind.
 */
export function startRinging(kind: 'incoming' | 'outgoing') {
  if (!enabled) {
    stopRinging();
    return;
  }
  if (ringKind === kind && ringTimer !== null) return;
  stopRinging();
  const context = audio();
  if (!context) return;
  ringKind = kind;
  const generation = ringGeneration;
  const output = context.createGain();
  output.gain.value = 1;
  output.connect(context.destination);
  ringOutput = output;

  const play = () => {
    if (!enabled || generation !== ringGeneration) {
      if (generation === ringGeneration) stopRinging();
      return;
    }
    const start = () => {
      // The context can resume after the call was already answered. Never
      // schedule a queued ring note once this ring has stopped or changed.
      if (!enabled || generation !== ringGeneration || ringKind !== kind) return;
      const bus = ringOutput;
      if (!bus) return;
      const t = context.currentTime + 0.01;
      if (kind === 'incoming') {
        // A phone-like pair, repeated every two seconds.
        note(context, t, 659.25, 0.2, 0.075, 'sine', bus);
        note(context, t + 0.24, 523.25, 0.26, 0.065, 'sine', bus);
      } else {
        // Ringback is quieter and slower, so it does not cover a voice.
        note(context, t, 440, 0.16, 0.045, 'sine', bus);
        note(context, t + 0.2, 480, 0.16, 0.04, 'sine', bus);
      }
    };
    if (context.state === 'suspended') void context.resume().then(start).catch(() => undefined);
    else start();
  };

  play();
  if (generation === ringGeneration && ringKind === kind) {
    ringTimer = window.setInterval(play, kind === 'incoming' ? 2000 : 3000);
  }
}

/** Stops a ring, clears its timer and silences any note already scheduled. */
export function stopRinging() {
  ringGeneration += 1;
  if (ringTimer !== null) {
    window.clearInterval(ringTimer);
    ringTimer = null;
  }
  ringKind = null;
  if (ringOutput) {
    try {
      ringOutput.disconnect();
    } catch {
      /* the context may already be closed */
    }
    ringOutput = null;
  }
}

let boardAudio: HTMLAudioElement | null = null;

/** Plays one soundboard clip. A new clip stops the one that is playing. */
export function playSoundboardSound(url: string) {
  try {
    if (boardAudio) {
      boardAudio.pause();
      boardAudio = null;
    }
    const audio = new Audio(url);
    audio.volume = 0.8;
    boardAudio = audio;
    audio.addEventListener('ended', () => {
      if (boardAudio === audio) boardAudio = null;
    });
    void audio.play().catch(() => undefined);
  } catch {
    /* no audio support: the toast still says what played */
  }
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
