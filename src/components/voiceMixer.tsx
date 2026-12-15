import { useState } from 'react';
import { Volume2 } from 'lucide-react';
import { readPersonVolumesMap, setPersonVolume } from '../lib/voice';

/** A small mixer for the other people in a call. Each slider is local only. */
export function VoiceMixer({ people }: { people: { id: string; name: string }[] }) {
  const [levels, setLevels] = useState<Record<string, number>>(() => readPersonVolumesMap());
  if (people.length === 0) return null;
  return (
    <div className="mx-3 mb-1 space-y-1.5 rounded-lg border border-ink-700 bg-ink-850/80 px-3 py-2 sm:mx-5">
      <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
        <Volume2 size={12} /> Call volume
      </p>
      {people.map((person) => {
        const value = Math.round((levels[person.id] ?? 1) * 100);
        return (
          <label key={person.id} className="flex items-center gap-2 text-[11px] text-slate-300">
            <span className="w-24 shrink-0 truncate">{person.name}</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={value}
              aria-label={`Volume for ${person.name}`}
              onChange={(event) => {
                const next = Number(event.target.value) / 100;
                setLevels((current) => ({ ...current, [person.id]: next }));
                setPersonVolume(person.id, next);
              }}
              className="min-w-0 flex-1 accent-tide-400"
            />
            <span className="w-8 shrink-0 text-right tabular-nums text-slate-500">{value}%</span>
          </label>
        );
      })}
    </div>
  );
}
