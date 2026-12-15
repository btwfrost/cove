import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../lib/store';

/**
 * A small emoji picker made of characters only, so it needs no download and no
 * permission. Groups keep it quick to scan; the box filters by name.
 */
type Group = { name: string; items: [string, string][] };

const GROUPS: Group[] = [
  {
    name: 'Faces',
    items: [
      ['😀', 'grin'], ['😃', 'smile'], ['😄', 'happy'], ['😁', 'beam'], ['😆', 'laugh'],
      ['😅', 'sweat smile'], ['😂', 'joy'], ['🤣', 'rolling laugh'], ['😊', 'blush'],
      ['🙂', 'slight smile'], ['😉', 'wink'], ['😍', 'heart eyes'], ['🥰', 'loving'],
      ['😘', 'kiss'], ['😎', 'cool'], ['🤩', 'star eyes'], ['🥳', 'party face'],
      ['😏', 'smirk'], ['😒', 'unamused'], ['😞', 'sad'], ['😔', 'pensive'],
      ['😢', 'cry'], ['😭', 'sob'], ['😤', 'triumph'], ['😡', 'angry'],
      ['🤯', 'mind blown'], ['😱', 'scream'], ['😴', 'sleep'], ['🤔', 'think'],
      ['🤫', 'shush'], ['🤗', 'hug'], ['🤐', 'zip'], ['🙄', 'eye roll'],
      ['😬', 'grimace'], ['🤓', 'nerd'], ['😇', 'angel'], ['🤠', 'cowboy'],
    ],
  },
  {
    name: 'Hands',
    items: [
      ['👍', 'thumbs up'], ['👎', 'thumbs down'], ['👏', 'clap'], ['🙌', 'raise hands'],
      ['🙏', 'please'], ['🤝', 'handshake'], ['👌', 'ok'], ['✌️', 'peace'],
      ['🤞', 'fingers crossed'], ['🤙', 'call me'], ['👋', 'wave'], ['💪', 'strong'],
      ['🫡', 'salute'], ['👀', 'eyes'], ['🖐️', 'hand'], ['✋', 'stop'],
    ],
  },
  {
    name: 'Hearts',
    items: [
      ['❤️', 'red heart'], ['🧡', 'orange heart'], ['💛', 'yellow heart'], ['💚', 'green heart'],
      ['💙', 'blue heart'], ['💜', 'purple heart'], ['🖤', 'black heart'], ['🤍', 'white heart'],
      ['💔', 'broken heart'], ['💖', 'sparkle heart'], ['💯', 'hundred'], ['✨', 'sparkles'],
    ],
  },
  {
    name: 'Animals',
    items: [
      ['🐶', 'dog'], ['🐱', 'cat'], ['🐭', 'mouse'], ['🐹', 'hamster'], ['🐰', 'rabbit'],
      ['🦊', 'fox'], ['🐻', 'bear'], ['🐼', 'panda'], ['🐨', 'koala'], ['🐯', 'tiger'],
      ['🦁', 'lion'], ['🐸', 'frog'], ['🐵', 'monkey'], ['🐧', 'penguin'], ['🐦', 'bird'],
      ['🦋', 'butterfly'], ['🐢', 'turtle'], ['🐟', 'fish'], ['🐙', 'octopus'], ['🦄', 'unicorn'],
    ],
  },
  {
    name: 'Food',
    items: [
      ['🍎', 'apple'], ['🍌', 'banana'], ['🍓', 'strawberry'], ['🍕', 'pizza'], ['🍔', 'burger'],
      ['🌮', 'taco'], ['🍣', 'sushi'], ['🍜', 'noodles'], ['🍩', 'donut'], ['🍪', 'cookie'],
      ['🎂', 'cake'], ['☕', 'coffee'], ['🍺', 'beer'], ['🍷', 'wine'], ['🥤', 'drink'],
    ],
  },
  {
    name: 'Things',
    items: [
      ['🔥', 'fire'], ['⭐', 'star'], ['🌟', 'glow star'], ['⚡', 'bolt'], ['💡', 'idea'],
      ['🎉', 'party'], ['🎊', 'confetti'], ['🎁', 'gift'], ['🏆', 'trophy'], ['🎮', 'game'],
      ['🎧', 'headphones'], ['🎵', 'music'], ['📷', 'camera'], ['💻', 'laptop'], ['📱', 'phone'],
      ['🚀', 'rocket'], ['⚽', 'football'], ['🏀', 'basketball'], ['🎯', 'target'], ['🧩', 'puzzle'],
      ['📌', 'pin'], ['📎', 'clip'], ['🔒', 'lock'], ['🔑', 'key'], ['🛠️', 'tools'],
    ],
  },
  {
    name: 'Symbols',
    items: [
      ['✅', 'check'], ['❌', 'cross'], ['⚠️', 'warning'], ['❓', 'question'], ['❗', 'bang'],
      ['➡️', 'right'], ['⬅️', 'left'], ['⬆️', 'up'], ['⬇️', 'down'], ['♻️', 'recycle'],
      ['🕒', 'clock'], ['☀️', 'sun'], ['🌙', 'moon'], ['☁️', 'cloud'], ['🌈', 'rainbow'],
      ['❄️', 'snow'], ['🌊', 'wave water'], ['🌱', 'seedling'], ['🌍', 'earth'], ['☘️', 'clover'],
    ],
  },
];

const ALL = GROUPS.flatMap((group) => group.items.map(([char, name]) => ({ char, name, group: group.name })));

export function EmojiPicker({
  onPick,
  onClose,
}: {
  onPick: (emoji: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Emoji a server uploaded. They insert their name, so the message reads the
  // same on a phone and in the Windows app without another download.
  const guild = useApp(
    (state) => state.guilds.find((entry) => entry.id === state.activeGuildId) ?? null,
  );
  const custom = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = guild?.emojis ?? [];
    if (!needle) return list;
    return list.filter((entry) => entry.name.includes(needle));
  }, [guild?.emojis, query]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return ALL;
    return ALL.filter((entry) => entry.name.includes(needle) || entry.group.toLowerCase().includes(needle));
  }, [query]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  function key(event: React.KeyboardEvent) {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setActive((index) => Math.min(index + 1, shown.length - 1));
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setActive((index) => Math.max(index - 1, 0));
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = 8;
      setActive((index) =>
        event.key === 'ArrowDown'
          ? Math.min(index + step, shown.length - 1)
          : Math.max(index - step, 0),
      );
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const pick = shown[active];
      if (pick) onPick(pick.char);
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-20" onClick={onClose} aria-hidden="true" />
      <div
        ref={boxRef}
        role="dialog"
        aria-label="Choose an emoji"
        onKeyDown={key}
        className="absolute bottom-full right-0 z-30 mb-2 w-[300px] max-w-[calc(100vw-2.5rem)] animate-pop-in rounded-md border border-ink-900 bg-ink-800 p-2 shadow-panel sm:w-[340px]"
      >
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={key}
          placeholder="Search emoji"
          aria-label="Search emoji"
          className="mb-2 w-full rounded-[3px] border border-ink-900 bg-ink-900 px-2.5 py-1.5 text-[13px] text-[#dbdee1] placeholder:text-ink-500 focus:outline-none focus:ring-1 focus:ring-tide-400"
        />
        <div className="max-h-[220px] overflow-y-auto">
          {query.trim() ? null : (
            <div className="flex flex-wrap gap-1 pb-1">
              {GROUPS.map((group) => (
                <button
                  key={group.name}
                  type="button"
                  onClick={() => {
                    setQuery(group.name === 'Faces' ? '' : group.name.toLowerCase());
                  }}
                  className="rounded-full border border-ink-650 px-2 py-0.5 text-[11px] font-medium text-ink-400 transition hover:border-ink-500 hover:text-white"
                >
                  {group.name}
                </button>
              ))}
            </div>
          )}
          {custom.length > 0 ? (
            <div className="mb-2 rounded-lg border border-ink-700/70 bg-ink-900/40 p-1.5">
              <p className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                {guild?.name ?? 'Server'} emoji
              </p>
              <div className="grid grid-cols-8 gap-0.5">
                {custom.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    title={`:${entry.name}:`}
                    aria-label={entry.name}
                    onClick={() => onPick(`:${entry.name}:`)}
                    className="rounded-lg py-1 transition hover:bg-ink-650"
                  >
                    <img
                      src={entry.url}
                      alt=""
                      loading="lazy"
                      className="mx-auto h-6 w-6 object-contain"
                    />
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {shown.length === 0 && custom.length === 0 ? (
            <p className="px-1 py-6 text-center text-xs text-slate-500">No emoji by that name.</p>
          ) : null}
          {shown.length === 0 ? null : (
            <div className="grid grid-cols-8 gap-0.5">
              {shown.map((entry, index) => (
                <button
                  key={`${entry.char}-${entry.name}`}
                  type="button"
                  title={entry.name}
                  aria-label={entry.name}
                  onClick={() => onPick(entry.char)}
                  onMouseEnter={() => setActive(index)}
                  className={`rounded-lg py-1 text-lg leading-none transition ${
                    index === active ? 'bg-ink-650' : 'hover:bg-ink-700'
                  }`}
                >
                  {entry.char}
                </button>
              ))}
            </div>
          )}
        </div>
        <p className="mt-1.5 px-1 text-[10px] text-slate-600">Arrows move · Enter adds · Esc closes</p>
      </div>
    </>
  );
}
