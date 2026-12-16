import { Check } from 'lucide-react';
import type { Note } from './shared';

type ContactTabProps = {
  notes: Note[] | null;
  onToggleNote: (note: Note) => void;
};

export function ContactTab({ notes, onToggleNote }: ContactTabProps) {
  return (
    <ul className="mt-4 space-y-2">
      {notes === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
      {notes?.length === 0 ? (
        <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
          No private messages yet.
        </li>
      ) : null}
      {notes?.map((note) => (
        <li
          key={note.id}
          className={`rounded-lg border p-3 ${
            note.handled ? 'border-ink-700 bg-ink-850/60 opacity-60' : 'border-ink-700 bg-ink-850'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="rounded bg-ink-900/70 px-1.5 py-0.5 font-medium text-tide-200">
              {note.topic}
            </span>
            <span>{new Date(note.createdAt).toLocaleString()}</span>
          </div>
          <p className="mt-1.5 text-sm text-slate-200">
            {note.user.displayName}{' '}
            <span className="text-slate-500">@{note.user.username}</span>
          </p>
          <p className="mt-1 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs leading-relaxed text-slate-300">
            {note.message}
          </p>
          <button
            type="button"
            onClick={() => onToggleNote(note)}
            className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white"
          >
            <Check size={12} /> {note.handled ? 'Mark as new' : 'Mark handled'}
          </button>
        </li>
      ))}
    </ul>
  );
}
