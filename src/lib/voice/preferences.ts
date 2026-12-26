import { state } from './state';

export const NOISE_GATE_KEY = 'cove.noisegate';
export const NOISE_SUPPRESSION_KEY = 'cove.noisesuppress';
export const HOLD_TO_TALK_KEY = 'cove.holdtotalk';
const VOLUMES_KEY = 'cove.volumes';
const BITRATE_KEY = 'cove.bitrate';
export const BITRATE_CHOICES = [32, 48, 64, 96] as const;
const DEFAULT_BITRATE = 64;

/** Noise gate is on unless someone turned it off. */
export function noiseGateEnabled(): boolean {
  try {
    return localStorage.getItem(NOISE_GATE_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** Browser noise suppression is on unless someone turned it off. */
export function browserNoiseSuppressionEnabled(): boolean {
  try {
    return localStorage.getItem(NOISE_SUPPRESSION_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** Hold-to-talk keeps the mic closed until Space or the mic button is held. */
export function holdToTalkEnabled(): boolean {
  try {
    return localStorage.getItem(HOLD_TO_TALK_KEY) === 'on';
  } catch {
    return false;
  }
}

function readPersonVolumes(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(VOLUMES_KEY) ?? '{}') as Record<string, unknown>;
    const clean: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const number = Number(value);
      if (Number.isFinite(number)) clean[key] = Math.min(1, Math.max(0, number));
    }
    return clean;
  } catch {
    return {};
  }
}

let personVolumes = readPersonVolumes();

/** A copy of every saved per-person volume, for mixer sliders. */
export function readPersonVolumesMap(): Record<string, number> {
  return { ...personVolumes };
}

export function personVolume(userId: string): number {
  return personVolumes[userId] ?? 1;
}

/** Sets how loud one other person is on this device only. */
export function setPersonVolume(userId: string, value: number) {
  const next = Math.min(1, Math.max(0, Number(value) || 0));
  personVolumes = { ...personVolumes, [userId]: next };
  try {
    localStorage.setItem(VOLUMES_KEY, JSON.stringify(personVolumes));
  } catch {
    /* private mode is fine */
  }
  const element = state.audioElements.get(userId);
  if (element) element.volume = next;
}

function readBitrate(): number {
  try {
    const value = Number(localStorage.getItem(BITRATE_KEY));
    return (BITRATE_CHOICES as readonly number[]).includes(value) ? value : DEFAULT_BITRATE;
  } catch {
    return DEFAULT_BITRATE;
  }
}

let bitrateKbps = readBitrate();

export function voiceBitrate(): number {
  return bitrateKbps;
}

/** Changes the ceiling on what we send. No audio restart. */
export function setVoiceBitrate(kbps: number) {
  const next = (BITRATE_CHOICES as readonly number[]).includes(kbps) ? kbps : DEFAULT_BITRATE;
  bitrateKbps = next;
  try {
    localStorage.setItem(BITRATE_KEY, String(next));
  } catch {
    /* private mode is fine */
  }
  for (const pc of state.peers.values()) {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'audio') continue;
      void applyVoiceBitrate(sender);
    }
  }
}

/** Raises the audio send ceiling and gives voice priority on the network. */
export async function applyVoiceBitrate(sender: RTCRtpSender) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    for (const encoding of params.encodings) {
      encoding.maxBitrate = bitrateKbps * 1000;
      encoding.priority = 'high';
      (encoding as RTCRtpEncodingParameters & { networkPriority?: string }).networkPriority = 'high';
    }
    await sender.setParameters(params);
  } catch {
    /* the browser keeps its default bitrate */
  }
}
