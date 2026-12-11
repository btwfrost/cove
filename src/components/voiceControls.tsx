import { useState } from 'react';
import { toast } from '../lib/store';
import {
  BITRATE_CHOICES,
  noiseGateEnabled,
  setNoiseGate,
  setVoiceBitrate,
  voiceBitrate,
} from '../lib/voice';

const QUALITY_LABEL: Record<number, string> = {
  24: 'Low',
  32: 'Normal',
  48: 'High',
};

/** Noise gate and voice quality. Mounted in the Account tab. */
export function VoiceControls() {
  const [gate, setGate] = useState(() => noiseGateEnabled());
  const [kbps, setKbps] = useState(() => voiceBitrate());

  return (
    <div className="space-y-4">
      <button
        type="button"
        aria-pressed={gate}
        onClick={() => {
          const next = !gate;
          setGate(next);
          setNoiseGate(next);
          toast(next ? 'Noise gate on.' : 'Noise gate off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-2xl border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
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

      <div>
        <p className="mb-2 flex items-baseline justify-between text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Voice quality
          <span className="normal-case tracking-normal text-slate-500">kilobits a second</span>
        </p>
        <div className="grid grid-cols-3 gap-1 rounded-xl border border-ink-700 bg-ink-900/50 p-1">
          {BITRATE_CHOICES.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => {
                setKbps(value);
                setVoiceBitrate(value);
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
          Applies at once to everyone in the call. Low is kind to weak connections.
        </p>
      </div>
    </div>
  );
}
