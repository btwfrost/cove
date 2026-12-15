import { useEffect, useMemo, useRef, useState } from 'react';
import { Hash, MessageSquare, Search, Volume2 } from 'lucide-react';
import { setActiveChannel, setActiveDm, useApp } from '../lib/store';
import { Avatar } from './ui';

type Item = {
  key: string;
  kind: 'channel' | 'member';
  label: string;
  hint: string;
  guildId: string;
  channelId?: string;
  userId?: string;
  color: string;
  avatarUrl?: string | null;
};

type Hit = {
  id: string;
  channelId: string | null;
  channelName: string;
  guildId: string | null;
  guildName: string | null;
  dmId: string | null;
  content: string;
  createdAt: number;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarColor: string;
    avatarUrl: string | null;
  };
};

function cut(text: string, length: number) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

export function Palette({
  onClose,
  scope,
}: {
  onClose: () => void;
  scope?: { id: string; name: string };
}) {
  const guilds = useApp((state) => state.guilds);
  // A channel search starts narrow and can be widened to the whole account.
  const [narrow, setNarrow] = useState(Boolean(scope));
  const only = narrow ? scope : undefined;
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [hits, setHits] = useState<Hit[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const items = useMemo<Item[]>(() => {
    const list: Item[] = [];
    for (const guild of guilds) {
      for (const channel of guild.channels) {
        list.push({
          key: `c-${channel.id}`,
          kind: 'channel',
          label: channel.name,
          hint: guild.name,
          guildId: guild.id,
          channelId: channel.id,
          color: channel.type === 'voice' ? '#7c9cff' : guild.iconColor,
        });
      }
      for (const member of guild.members) {
        if (list.some((item) => item.key === `m-${member.id}`)) continue;
        list.push({
          key: `m-${member.id}`,
          kind: 'member',
          label: member.displayName,
          hint: `@${member.username} · ${guild.name}`,
          guildId: guild.id,
          userId: member.id,
          color: member.avatarColor,
          avatarUrl: member.avatarUrl,
        });
      }
    }
    return list;
  }, [guilds]);

  const filtered = useMemo(() => {
    // Inside one channel there is no jump list, only messages.
    if (only) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return items.filter((item) => item.kind === 'channel').slice(0, 8);
    }
    return items
      .filter(
        (item) =>
          item.label.toLowerCase().includes(needle) || item.hint.toLowerCase().includes(needle),
      )
      .slice(0, 9);
  }, [items, query, only]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  // Channels and people come first, then the message hits, in the order they
  // are drawn. One index walks that one flat list.
  const total = filtered.length + hits.length;

  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(total - 1, 0)));
  }, [total]);

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-row="${index}"]`);
    node?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  function openAt(position: number) {
    if (position < filtered.length) {
      choose(filtered[position]);
      return;
    }
    const hit = hits[position - filtered.length];
    if (hit) openHit(hit);
  }

  // Ask the server for messages 250 ms after the last letter, and only keep the
  // newest answer so a slow reply cannot replace a newer one.
  useEffect(() => {
    const needle = query.trim();
    if (needle.length < 2) {
      requestSeq.current += 1;
      setHits([]);
      setSearching(false);
      return;
    }

    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setSearching(true);

    const timer = window.setTimeout(() => {
      const channelQuery = only ? `&channelId=${encodeURIComponent(only.id)}` : '';
      fetch(`/api/search/messages?q=${encodeURIComponent(needle)}${channelQuery}`, {
        credentials: 'same-origin',
      })
        .then(async (response) => {
          if (!response.ok) return { results: [] as Hit[] };
          return (await response.json()) as { results?: Hit[] };
        })
        .then((data) => {
          if (seq !== requestSeq.current) return;
          setHits(data.results ?? []);
          setSearching(false);
        })
        .catch(() => {
          if (seq !== requestSeq.current) return;
          setHits([]);
          setSearching(false);
        });
    }, 250);

    return () => window.clearTimeout(timer);
  }, [query, only]);

  function choose(item: Item | undefined) {
    if (!item) return;
    if (item.kind === 'channel' && item.channelId) {
      setActiveChannel(item.guildId, item.channelId);
    } else if (item.kind === 'member') {
      const guild = guilds.find((g) => g.id === item.guildId);
      const text = guild?.channels.find((c) => c.type === 'text');
      if (guild && text) setActiveChannel(guild.id, text.id);
    }
    onClose();
  }

  function openHit(hit: Hit) {
    if (hit.guildId && hit.channelId) setActiveChannel(hit.guildId, hit.channelId);
    else if (hit.dmId) setActiveDm(hit.dmId);
    onClose();
  }

  const asked = query.trim().length >= 2;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[14vh] backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg animate-pop-in overflow-hidden rounded-lg border border-ink-600 bg-ink-800 shadow-panel">
        <div className="flex items-center gap-2.5 border-b border-ink-700 px-4 py-3">
          <Search size={16} className="text-slate-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                onClose();
                return;
              }
              // With nothing to pick, the arrows keep moving the caret.
              if (total === 0) return;
              const last = total - 1;
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setIndex((current) => Math.min(current + 1, last));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setIndex((current) => Math.max(current - 1, 0));
              } else if (event.key === 'Home') {
                event.preventDefault();
                setIndex(0);
              } else if (event.key === 'End') {
                event.preventDefault();
                setIndex(last);
              } else if (event.key === 'PageDown') {
                event.preventDefault();
                setIndex((current) => Math.min(current + 5, last));
              } else if (event.key === 'PageUp') {
                event.preventDefault();
                setIndex((current) => Math.max(current - 5, 0));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                openAt(index);
              }
            }}
            placeholder={
              only ? `Search in #${only.name}…` : 'Jump to a channel or person, or find a message…'
            }
            className="w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          <kbd className="rounded border border-ink-600 px-1.5 py-0.5 text-[10px] text-slate-500">
            esc
          </kbd>
        </div>

        <div ref={listRef} className="max-h-80 overflow-y-auto p-2">
          {filtered.length === 0 ? (
            asked ? null : (
              <p className="px-3 py-6 text-center text-sm text-slate-500">Nothing matched that.</p>
            )
          ) : (
            filtered.map((item, itemIndex) => (
              <button
                key={item.key}
                type="button"
                data-row={itemIndex}
                aria-current={itemIndex === index ? 'true' : undefined}
                onMouseEnter={() => setIndex(itemIndex)}
                onClick={() => choose(item)}
                className={`flex w-full items-center gap-3 rounded-[4px] px-3 py-2.5 text-left transition ${
                  itemIndex === index ? 'bg-ink-650' : 'hover:bg-ink-700/60'
                }`}
              >
                {item.kind === 'channel' ? (
                  item.color === '#7c9cff' ? (
                    <Volume2 size={16} className="text-slate-400" />
                  ) : (
                    <Hash size={16} className="text-slate-400" />
                  )
                ) : (
                  <Avatar name={item.label} color={item.color} size={24} src={item.avatarUrl} />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-slate-100">{item.label}</span>
                  <span className="block truncate text-xs text-slate-500">{item.hint}</span>
                </span>
                <span className="text-[10px] uppercase tracking-wider text-slate-600">
                  {item.kind}
                </span>
              </button>
            ))
          )}

          {asked ? (
            <div className="mt-1 border-t border-ink-700 pt-1">
              <p className="flex items-center justify-between px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                  {only ? `Messages in #${only.name}` : 'Messages'}
                <span className="flex items-center gap-2 normal-case tracking-normal text-slate-600">
                  {only ? (
                    <button
                      type="button"
                      onClick={() => setNarrow(false)}
                      className="rounded border border-ink-600 px-1.5 py-0.5 text-[10px] text-slate-300 hover:border-ink-500 hover:text-white"
                    >
                      Search all
                    </button>
                  ) : null}
                  {searching ? 'Searching…' : `${hits.length} found`}
                </span>
              </p>
              {hits.map((hit, hitIndex) => {
                const row = filtered.length + hitIndex;
                return (
                <button
                  key={hit.id}
                  type="button"
                  data-row={row}
                  aria-current={row === index ? 'true' : undefined}
                  onMouseEnter={() => setIndex(row)}
                  onClick={() => openHit(hit)}
                  className={`flex w-full items-start gap-3 rounded-[4px] px-3 py-2 text-left transition ${
                    row === index ? 'bg-ink-650' : 'hover:bg-ink-700/60'
                  }`}
                >
                  <MessageSquare size={15} className="mt-0.5 shrink-0 text-slate-500" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5 text-xs">
                      <span className="truncate font-medium text-slate-200">
                        {hit.author.displayName}
                      </span>
                      <span className="truncate text-slate-500">
                        {hit.guildName ? `#${hit.channelName}` : hit.channelName}
                      </span>
                      <span className="ml-auto shrink-0 text-[10px] text-slate-600">
                        {new Date(hit.createdAt).toLocaleDateString()}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-slate-400">
                      {cut(hit.content, 90)}
                    </span>
                  </span>
                </button>
                );
              })}
              {!searching && hits.length === 0 ? (
                <p className="px-3 py-2 text-xs text-slate-500">No messages matched.</p>
              ) : null}
            </div>
          ) : null}
        </div>

        <p className="flex items-center gap-1.5 border-t border-ink-700 px-4 py-1.5 text-[10px] text-slate-600">
          <span>↑↓ move</span>
          <span aria-hidden="true">·</span>
          <span>Enter open</span>
          <span aria-hidden="true">·</span>
          <span>Esc close</span>
        </p>
      </div>
    </div>
  );
}
