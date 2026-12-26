import { useEffect, useState } from 'react';
import { toast } from '../lib/store';
import {
  BITRATE_CHOICES,
  browserNoiseSuppressionEnabled,
  holdToTalkEnabled,
  noiseGateEnabled,
  setBrowserNoiseSuppression,
  setHoldToTalk,
  setNoiseGate,
  setVoiceBitrate,
  switchMicrophone,
  switchOutputDevice,
  voiceBitrate,
} from '../lib/voice';
import {
  listAudioDevices,
  onDevicesChanged,
  outputSupported,
  preferredInput,
  preferredOutput,
  setPreferredInput,
  setPreferredOutput,
  type AudioChoice,
} from '../lib/audioDevices';
import { retuneSfuBitrate } from '../lib/voice/sfu';

const QUALITY_LABEL: Record<number, string> = {
  32: 'Low',
  48: 'Normal',
  64: 'High',
  96: 'Studio',
};

const selectClass =
  'w-full rounded-lg border border-ink-700 bg-ink-900/70 px-3 py-2 text-sm text-slate-200 outline-none transition focus:border-tide-500';

/** Microphone, speaker, noise gate and voice quality. Mounted in the Account tab. */
export function VoiceControls() {
  const [gate, setGate] = useState(() => noiseGateEnabled());
  const [noiseSuppression, setNoiseSuppression] = useState(() => browserNoiseSuppressionEnabled());
  const [ptt, setPtt] = useState(() => holdToTalkEnabled());
  const [kbps, setKbps] = useState(() => voiceBitrate());
  const [inputs, setInputs] = useState<AudioChoice[]>([]);
  const [outputs, setOutputs] = useState<AudioChoice[]>([]);
  const [micId, setMicId] = useState(() => preferredInput());
  const [speakerId, setSpeakerId] = useState(() => preferredOutput());
  const [named, setNamed] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => {
      void listAudioDevices().then(({ inputs: nextInputs, outputs: nextOutputs }) => {
        if (!alive) return;
        setInputs(nextInputs);
        setOutputs(nextOutputs);
        setNamed(nextInputs.some((device) => !/^Microphone \d+$/.test(device.label)));
      });
    };
    load();
    const stop = onDevicesChanged(load);
    return () => {
      alive = false;
      stop();
    };
  }, []);

  const micValue = inputs.some((device) => device.id === micId) ? micId : '';
  const speakerValue = outputs.some((device) => device.id === speakerId) ? speakerId : '';

  return (
    <div className="space-y-4">
      <div>
        <p className="mb-2 text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Microphone
        </p>
        <select
          value={micValue}
          onChange={(event) => {
            const value = event.target.value;
            setMicId(value);
            setPreferredInput(value);
            void switchMicrophone(value);
          }}
          className={selectClass}
          aria-label="Microphone"
        >
          <option value="">System default</option>
          {inputs.map((device) => (
            <option key={device.id} value={device.id}>
              {device.label}
            </option>
          ))}
        </select>
        <p className="mt-1.5 text-[11px] text-slate-500">
          Takes effect at once in a call. A headset is best.
        </p>
      </div>

      <div>
        <p className="mb-2 text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Speaker or headset
        </p>
        <select
          value={speakerValue}
          onChange={(event) => {
            const value = event.target.value;
            setSpeakerId(value);
            setPreferredOutput(value);
            void switchOutputDevice(value);
          }}
          className={selectClass}
          aria-label="Speaker or headset"
          disabled={!outputSupported()}
        >
          <option value="">System default</option>
          {outputs.map((device) => (
            <option key={device.id} value={device.id}>
              {device.label}
            </option>
          ))}
        </select>
        <p className="mt-1.5 text-[11px] text-slate-500">
          {outputSupported()
            ? named || outputs.some((device) => !/^Speaker \d+$/.test(device.label))
              ? 'Every voice in the call plays here.'
              : 'Join or test a call once to see the names of your speakers.'
            : 'This browser plays audio on the system speaker. The Windows app can choose one.'}
        </p>
      </div>

      <button
        type="button"
        aria-pressed={gate}
        onClick={() => {
          const next = !gate;
          setGate(next);
          setNoiseGate(next);
          toast(next ? 'Noise gate on.' : 'Noise gate off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Noise gate</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            Cuts the room noise between words. Takes effect in the next sentence.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
            gate ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
              gate ? 'translate-x-[16px]' : 'translate-x-0'
            }`}
          />
        </span>
      </button>

      <button
        type="button"
        aria-pressed={noiseSuppression}
        onClick={() => {
          const next = !noiseSuppression;
          setNoiseSuppression(next);
          setBrowserNoiseSuppression(next);
          toast(next ? 'Noise suppression on.' : 'Noise suppression off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Browser noise suppression</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            Removes background noise before it reaches the call. Reopens the mic when changed.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
            noiseSuppression ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
              noiseSuppression ? 'translate-x-[16px]' : 'translate-x-0'
            }`}
          />
        </span>
      </button>

      <button
        type="button"
        aria-pressed={ptt}
        onClick={() => {
          const next = !ptt;
          setPtt(next);
          setHoldToTalk(next);
          toast(next ? 'Hold-to-talk on. Hold Space to speak.' : 'Hold-to-talk off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Hold-to-talk</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            Keep your mic muted. Hold Space or the mic button while you speak.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
            ptt ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
              ptt ? 'translate-x-[16px]' : 'translate-x-0'
            }`}
          />
        </span>
      </button>

      <div>
        <p className="mb-2 flex items-baseline justify-between text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Voice quality
          <span className="normal-case tracking-normal text-slate-500">kilobits a second</span>
        </p>
        <div className="grid grid-cols-4 gap-1 rounded-lg border border-ink-700 bg-ink-900/50 p-1">
          {BITRATE_CHOICES.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => {
                setKbps(value);
                setVoiceBitrate(value);
                void retuneSfuBitrate();
                toast(`Voice quality: ${QUALITY_LABEL[value]}.`, 'info');
              }}
              className={`rounded-lg px-2 py-2 text-xs font-medium transition ${
                kbps === value
                  ? 'bg-ink-650 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {QUALITY_LABEL[value]}
              <span className="mt-0.5 block text-[10px] font-normal text-slate-500">{value} kbps</span>
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-[11px] text-slate-500">
          High (64 kbps) is the default for clear voice. Low is kind to weak connections.
        </p>
      </div>
    </div>
  );
}
