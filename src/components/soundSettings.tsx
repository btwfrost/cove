import { useState } from 'react';
import { Play, Volume2 } from 'lucide-react';
import {
  SOUND_LABELS,
  SOUND_ORDER,
  setSoundEnabled,
  setSoundsEnabled,
  soundEnabled,
  soundsEnabled,
  testSound,
  type SoundName,
} from '../lib/sounds';
import { toast } from '../lib/store';

/** Master switch, one switch per cue, and a test button for every cue. */
export function SoundSettings() {
  const [master, setMaster] = useState(() => soundsEnabled());
  const [choices, setChoices] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(SOUND_ORDER.map((name) => [name, soundEnabled(name)])),
  );

  function toggleMaster() {
    const next = !master;
    setSoundsEnabled(next);
    setMaster(next);
    toast(next ? 'Sounds on.' : 'Sounds off.', 'info');
  }

  function toggle(name: SoundName) {
    const next = !choices[name];
    setSoundEnabled(name, next);
    setChoices((current) => ({ ...current, [name]: next }));
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-tide-500/10 text-tide-300">
          <Volume2 size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-slate-100">Sounds</p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            Short tones for messages, mentions, calls and microphone changes. Choose each one, and
            use Play to hear it now.
          </p>
        </div>
      </div>

      <button
        type="button"
        aria-pressed={master}
        onClick={toggleMaster}
        className="flex w-full items-center justify-between rounded-2xl border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">All sounds</span>
          <span className="mt-0.5 block text-xs text-slate-500">The master switch.</span>
        </span>
        <Switch on={master} />
      </button>

      <div className="overflow-hidden rounded-2xl border border-ink-700 bg-ink-900/40">
        {SOUND_ORDER.map((name, index) => (
          <div
            key={name}
            className={`flex items-center gap-2.5 px-3 py-2 ${
              index > 0 ? 'border-t border-ink-800' : ''
            }`}
          >
            <span className="min-w-0 flex-1 text-sm text-slate-300">{SOUND_LABELS[name]}</span>
            <button
              type="button"
              onClick={() => testSound(name)}
              title={`Play ${SOUND_LABELS[name].toLowerCase()}`}
              aria-label={`Play ${SOUND_LABELS[name].toLowerCase()}`}
              className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-tide-500/50 hover:text-tide-200"
            >
              <Play size={13} />
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={choices[name] !== false}
              aria-label={SOUND_LABELS[name]}
              onClick={() => toggle(name)}
              disabled={!master}
              className="disabled:opacity-40"
            >
              <Switch on={choices[name] !== false} />
            </button>
          </div>
        ))}
      </div>

      <p className="px-1 text-[11px] leading-relaxed text-slate-500">
        If a test is silent, click the page once, then try again. Browsers keep audio asleep until
        the first click or key press.
      </p>
    </div>
  );
}

function Switch({ on }: { on: boolean }) {
  return (
    <span
      className={`relative block h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
        on ? 'bg-tide-400' : 'bg-ink-600'
      }`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
          on ? 'translate-x-[16px]' : 'translate-x-0'
        }`}
      />
    </span>
  );
}
