import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

type Gif = { id: string; title: string; url: string; preview: string };

/**
 * Search for a GIF and put its address in the message box. Trending GIFs show
 * first, like a fresh page in Discord. The server keeps the key; without one
 * it answers plainly and this panel says so.
 */
export function GifPicker({ onPick, onClose }: { onPick: (url: string) => void; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Gif[] | null>(null);
  const [mode, setMode] = useState<'trending' | 'results'>('trending');
  // The word the pictures on screen belong to, so Enter knows whether to
  // search again or to pick the one already chosen.
  const [searched, setSearched] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [trendError, setTrendError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.focus();
    const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // What is hot right now, before anyone types a word.
  useEffect(() => {
    let live = true;
    setBusy(true);
    fetch('/api/gifs/trending', { credentials: 'same-origin' })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as {
          results?: Gif[];
          error?: string;
        } | null;
        if (!live) return;
        if (!res.ok) {
          setTrendError(data?.error ?? 'Trending GIFs did not answer.');
          return;
        }
        setItems(data?.results ?? []);
        setActive(0);
      })
      .catch(() => {
        if (live) setTrendError('Trending GIFs did not answer.');
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, []);

  async function search(term: string) {
    if (term.trim().length < 2) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/gifs?q=${encodeURIComponent(term.trim())}`, {
        credentials: 'same-origin',
      });
      const data = (await res.json().catch(() => null)) as { results?: Gif[]; error?: string } | null;
      if (!res.ok) {
        setItems([]);
        setMode('results');
        setError(data?.error ?? 'GIF search did not answer.');
        return;
      }
      setItems(data?.results ?? []);
      setMode('results');
      setSearched(term.trim());
      setActive(0);
    } catch {
      setItems([]);
      setMode('results');
      setError('GIF search did not answer.');
    } finally {
      setBusy(false);
    }
  }

  const shownError = error ?? (mode === 'trending' ? trendError : null);

  return (
    <div className="absolute bottom-full right-0 z-30 mb-2 w-[min(22rem,calc(100vw-2rem))] rounded-md border border-ink-900 bg-ink-800 p-2 shadow-panel">
      <div className="flex items-center gap-2">
        <input
          ref={input}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              const word = query.trim();
              // Only pick a picture when the grid already shows this word.
              if (mode === 'results' && word === searched && items && items.length) {
                onPick(items[active]?.url ?? items[0].url);
              } else {
                void search(word);
              }
            }
            if (event.key === 'ArrowRight') setActive((one) => Math.min(one + 1, (items?.length ?? 1) - 1));
            if (event.key === 'ArrowLeft') setActive((one) => Math.max(0, one - 1));
          }}
          placeholder="Search GIFs"
          aria-label="Search GIFs"
          className="min-w-0 flex-1 rounded-lg border border-ink-650 bg-ink-900 px-2 py-1.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-tide-500/50"
        />
        <button
          type="button"
          onClick={() => void search(query)}
          disabled={query.trim().length < 2 || busy}
          title="Search GIFs"
          aria-label="Search GIFs"
          className="rounded-lg bg-tide-500/15 px-2 py-1.5 text-[11px] font-semibold text-tide-200 transition hover:bg-tide-500/25 disabled:opacity-40"
        >
          Search
        </button>
        <button
          type="button"
          onClick={onClose}
          title="Close GIF search"
          aria-label="Close GIF search"
          className="rounded p-1 text-slate-500 transition hover:bg-ink-700 hover:text-white"
        >
          <X size={14} />
        </button>
      </div>
      <div className="mt-2 max-h-64 overflow-y-auto">
        <p className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
          {mode === 'trending' ? 'Trending' : 'Results'}
        </p>
        {busy ? <p className="p-3 text-xs text-slate-400">Looking…</p> : null}
        {shownError ? <p className="p-3 text-xs text-rose-300">{shownError}</p> : null}
        {!busy && !shownError && items && !items.length ? (
          <p className="p-3 text-xs text-slate-400">No GIF for that word.</p>
        ) : null}
        {!busy && !shownError && !items ? (
          <p className="p-3 text-xs text-slate-500">Type a word, then press Enter.</p>
        ) : null}
        <div className="grid grid-cols-3 gap-1">
          {(items ?? []).map((gif, index) => (
            <button
              key={gif.id}
              type="button"
              onClick={() => onPick(gif.url)}
              title={gif.title}
              aria-label={gif.title}
              className={`overflow-hidden rounded-lg border ${
                index === active ? 'border-tide-400' : 'border-transparent'
              }`}
            >
              <img src={gif.preview} alt={gif.title} className="h-16 w-full object-cover" />
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 text-right text-[10px] text-slate-500">
        Powered by{' '}
        <a
          href="https://giphy.com"
          target="_blank"
          rel="noreferrer noopener"
          className="underline hover:text-slate-300"
        >
          GIPHY
        </a>
      </p>
    </div>
  );
}
