import { Bot, CornerDownLeft } from 'lucide-react';

export type MentionPerson = {
  id: string;
  username: string;
  displayName: string;
  isBot?: boolean;
};

export type MentionState = { start: number; query: string } | null;

/** Finds an @word that ends at the caret and has no space in it. */
export function mentionAt(value: string, caret: number): MentionState {
  const before = value.slice(0, caret);
  const match = /(?:^|\s)@([a-zA-Z0-9_.-]{0,32})$/.exec(before);
  if (!match) return null;
  return { start: before.lastIndexOf('@'), query: match[1].toLowerCase() };
}

export function filterMentions(people: MentionPerson[], query: string, limit = 8): MentionPerson[] {
  const wanted = query.trim().toLowerCase();
  const seen = new Set<string>();
  const list: MentionPerson[] = [];
  for (const person of people) {
    if (seen.has(person.id)) continue;
    if (
      wanted &&
      !person.username.toLowerCase().includes(wanted) &&
      !person.displayName.toLowerCase().includes(wanted)
    ) {
      continue;
    }
    seen.add(person.id);
    list.push(person);
    if (list.length >= limit) break;
  }
  return list;
}

/** Puts @username at the @word and leaves the caret after a space. */
export function insertMention(
  textarea: HTMLTextAreaElement | null,
  value: string,
  state: NonNullable<MentionState>,
  username: string,
  setValue: (next: string) => void,
): number {
  const caret = textarea?.selectionStart ?? value.length;
  const inserted = `@${username} `;
  const next = `${value.slice(0, state.start)}${inserted}${value.slice(caret)}`;
  setValue(next);
  const nextCaret = state.start + inserted.length;
  if (textarea) {
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(nextCaret, nextCaret);
    });
  }
  return nextCaret;
}

export function MentionMenu({
  people,
  active,
  onPick,
}: {
  people: MentionPerson[];
  active: number;
  onPick: (person: MentionPerson) => void;
}) {
  if (!people.length) return null;
  return (
    <div
      role="listbox"
      aria-label="Mention someone"
      className="absolute bottom-full left-2 z-40 mb-1 w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-ink-600 bg-ink-800 p-1 shadow-panel"
    >
      <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
        Mention someone
      </p>
      {people.map((person, index) => (
        <button
          key={person.id}
          type="button"
          role="option"
          aria-selected={index === active}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(person)}
          className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition ${
            index === active ? 'bg-ink-650 text-white' : 'text-slate-300 hover:bg-ink-700'
          }`}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-ink-600 text-[10px] font-semibold uppercase text-slate-300">
            {person.displayName.slice(0, 1)}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {person.displayName}
            <span className="ml-1 text-xs text-slate-500">@{person.username}</span>
          </span>
          {person.isBot ? (
            <span className="flex items-center gap-1 rounded bg-white/10 px-1 py-px text-[9px] font-bold tracking-wide text-slate-400">
              <Bot size={9} /> BOT
            </span>
          ) : null}
          {index === active ? <CornerDownLeft size={12} className="text-slate-500" /> : null}
        </button>
      ))}
    </div>
  );
}
