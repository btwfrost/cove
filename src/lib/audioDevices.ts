/**
 * Microphone and speaker choice.
 *
 * The browser does not remember a device for us, so the choice lives in local
 * storage and is applied to every new call, every new remote audio element and
 * every screen share that starts later. The .exe app uses the same web code.
 */

const INPUT_KEY = 'cove.mic.device';
const OUTPUT_KEY = 'cove.speaker.device';

export type AudioChoice = { id: string; label: string };

function read(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function write(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* a private window can refuse storage; the default device still works */
  }
}

export function preferredInput(): string {
  return read(INPUT_KEY);
}

export function preferredOutput(): string {
  return read(OUTPUT_KEY);
}

export function setPreferredInput(deviceId: string) {
  write(INPUT_KEY, deviceId);
}

export function setPreferredOutput(deviceId: string) {
  write(OUTPUT_KEY, deviceId);
}

export function outputSupported(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    'setSinkId' in (HTMLMediaElement.prototype as unknown as Record<string, unknown>)
  );
}

/** Points one audio element at a speaker or headset. Old browsers just ignore it. */
export async function applySink(element: HTMLMediaElement, deviceId: string): Promise<void> {
  if (!deviceId) return;
  const target = element as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
  if (!target.setSinkId) return;
  try {
    await target.setSinkId(deviceId);
  } catch {
    /* the device was unplugged; the default speaker still plays */
  }
}

/** A short, readable label. Chrome hides labels until the mic is allowed. */
export async function listAudioDevices(): Promise<{ inputs: AudioChoice[]; outputs: AudioChoice[] }> {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [] };
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs: AudioChoice[] = [];
    const outputs: AudioChoice[] = [];
    for (const device of all) {
      if (device.kind === 'audioinput') {
        inputs.push({
          id: device.deviceId,
          label: device.label || `Microphone ${inputs.length + 1}`,
        });
      } else if (device.kind === 'audiooutput') {
        outputs.push({
          id: device.deviceId,
          label: device.label || `Speaker ${outputs.length + 1}`,
        });
      }
    }
    return { inputs, outputs };
  } catch {
    return { inputs: [], outputs: [] };
  }
}

/** Runs `listener` when a microphone or headset is plugged in or removed. */
export function onDevicesChanged(listener: () => void): () => void {
  const media = navigator.mediaDevices;
  if (!media?.addEventListener) return () => undefined;
  media.addEventListener('devicechange', listener);
  return () => media.removeEventListener('devicechange', listener);
}
