import { useEffect, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import { Button } from './ui';
import { preferredInput } from '../lib/audioDevices';

/**
 * The loudness of a microphone stream, from 0 to 1, with a little smoothing so
 * the bar moves like a voice and not like a flicker.
 */
export function useMicLevel(stream: MediaStream | null): number {
  const [level, setLevel] = useState(0);

  useEffect(() => {
    if (!stream) {
      setLevel(0);
      return;
    }
    let ctx: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let frame = 0;
    let smooth = 0;
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new Ctor();
      source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.4;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      if (ctx.state === 'suspended') void ctx.resume();

      const tick = () => {
        analyser.getByteTimeDomainData(buffer);
        let sum = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const value = (buffer[i] - 128) / 128;
          sum += value * value;
        }
        const rms = Math.sqrt(sum / buffer.length);
        // A quiet room sits near 0.01 and speech near 0.1, so the curve lifts
        // the useful part and lets the top of the bar mean "loud".
        const scaled = Math.min(1, Math.pow(rms / 0.22, 0.65));
        smooth = scaled > smooth ? scaled : smooth * 0.8 + scaled * 0.2;
        setLevel(smooth);
        frame = window.requestAnimationFrame(tick);
      };
      frame = window.requestAnimationFrame(tick);
    } catch {
      setLevel(0);
    }

    return () => {
      window.cancelAnimationFrame(frame);
      try {
        source?.disconnect();
      } catch {
        /* already gone */
      }
      void ctx?.close().catch(() => undefined);
      setLevel(0);
    };
  }, [stream]);

  return level;
}

const BAR_COUNT = 22;

/** A row of little bars, lit up to the current level. */
export function MicLevelBar({ level, muted }: { level: number; muted?: boolean }) {
  const lit = muted ? 0 : Math.round(Math.min(1, Math.max(0, level)) * BAR_COUNT);
  return (
    <div
      className="flex h-6 items-end gap-[3px]"
      role="meter"
      aria-label="Microphone level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(level * 100)}
    >
      {Array.from({ length: BAR_COUNT }, (_, index) => {
        const on = index < lit;
        const height = 6 + Math.round((index / (BAR_COUNT - 1)) * 16);
        return (
          <span
            key={index}
            className={`w-[5px] rounded-full transition-colors duration-75 ${
              on ? (index > BAR_COUNT - 4 ? 'bg-amber-300' : 'bg-tide-400') : 'bg-ink-600'
            }`}
            style={{ height }}
          />
        );
      })}
    </div>
  );
}

/** A microphone test that never joins a room: it only opens and releases the mic. */
export function MicTest() {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const level = useMicLevel(stream);

  function stop() {
    if (stream) for (const track of stream.getTracks()) track.stop();
    setStream(null);
  }

  async function start() {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('This browser cannot open a microphone.');
      return;
    }
    try {
      const next = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          deviceId: preferredInput() ? { ideal: preferredInput() } : undefined,
        },
        video: false,
      });
      setStream(next);
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      setError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'The browser blocked the microphone. Allow it for Cove, then try again.'
          : name === 'NotFoundError'
            ? 'No microphone found. Plug one in, then try again.'
            : 'Could not open the microphone.',
      );
    }
  }

  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const state = !stream
    ? 'idle'
    : level < 0.02
      ? 'quiet'
      : level > 0.88
        ? 'loud'
        : 'good';

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Test your microphone</p>
      <p className="mt-0.5 text-xs text-slate-500">
        Opens your mic here only. It does not join a room, and nothing is recorded.
      </p>

      <div className="mt-3 flex items-center gap-3">
        <MicLevelBar level={level} muted={!stream} />
        {stream ? (
          <Button type="button" variant="ghost" onClick={stop}>
            <MicOff size={15} /> Stop
          </Button>
        ) : (
          <Button type="button" onClick={() => void start()}>
            <Mic size={15} /> Start test
          </Button>
        )}
      </div>

      <p className="mt-2 text-xs text-slate-400">
        {error
          ? error
          : state === 'idle'
            ? 'Press start, then speak.'
            : state === 'quiet'
              ? 'Quiet. Speak, or move closer to the mic.'
              : state === 'loud'
                ? 'Very loud. Lower the input or move back a little.'
                : 'Good. Your voice comes through.'}
      </p>
    </div>
  );
}
