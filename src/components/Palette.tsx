import { useEffect, useMemo, useRef, useState } from 'react';
import { Hash, Search, Volume2 } from 'lucide-react';
import { setActiveChannel, useApp } from '../lib/store';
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

export function Palette({ onClose }: { onClose: () => void }) {
  const guilds = useApp((state) => state.guilds);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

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
  }, [items, query]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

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

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[14vh] backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg animate-pop-in overflow-hidden rounded-2xl border border-ink-600 bg-ink-800 shadow-panel">
        <div className="flex items-center gap-2.5 border-b border-ink-700 px-4 py-3">
          <Search size={16} className="text-slate-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') onClose();
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setIndex((current) => Math.min(current + 1, filtered.length - 1));
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                setIndex((current) => Math.max(current - 1, 0));
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                choose(filtered[index]);
              }
            }}
            placeholder="Jump to a channel or person…"
            className="w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          <kbd className="rounded border border-ink-600 px-1.5 py-0.5 text-[10px] text-slate-500">
            esc
          </kbd>
        </div>

        <div className="max-h-80 overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-slate-500">Nothing matched that.</p>
          ) : (
            filtered.map((item, itemIndex) => (
              <button
                key={item.key}
                type="button"
                onMouseEnter={() => setIndex(itemIndex)}
                onClick={() => choose(item)}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition ${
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
        </div>
      </div>
    </div>
  );
}
