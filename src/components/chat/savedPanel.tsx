import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bookmark, ExternalLink, Search, X } from 'lucide-react';
import { api } from '../../lib/api';
import { rememberJump } from '../../lib/jump';
import { setActiveChannel, setActiveDm, setSavedLocal, toast } from '../../lib/store';
import { fullStamp } from '../../lib/time';
import type { SavedMessage } from '../../lib/types';
import { Avatar, inputClass } from '../ui';
import { MessageText } from '../../lib/text';
import { AttachmentCard } from './attachmentCard';
import { SidePanel } from './sidePanel';

/**
 * Every message this person kept, from servers and from direct messages. A
 * saved message can sit anywhere, so each row names its place and can open it.
 */
export function SavedPanel({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<SavedMessage[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await api.savedMessages();
      setItems(data.saved);
      setError('');
    } catch (next) {
      setError(next instanceof Error ? next.message : 'Could not load the saved messages.');
    }
  }, []);

  useEffect(() => {
    void load();
    const changed = () => void load();
    window.addEventListener('cove:saved-changed', changed);
    return () => window.removeEventListener('cove:saved-changed', changed);
  }, [load]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!items || !needle) return items;
    return items.filter((message) =>
      [message.content, message.authorName, message.channelName, message.guildName, message.dmName]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(needle)),
    );
  }, [items, query]);

  function open(message: SavedMessage) {
    if (message.dmId) {
      // The DM list reads this key when it opens. A DM that is already open
      // gets the same event the channel list uses.
      rememberJump(`dm:${message.dmId}`, message.id);
      setActiveDm(message.dmId);
      window.dispatchEvent(new CustomEvent('cove:jump-message'));
    } else if (message.channelId && message.guildId) {
      rememberJump(message.channelId, message.id);
      setActiveChannel(message.guildId, message.channelId);
      // The same channel changes no state, so tell the open list to look now.
      window.dispatchEvent(new CustomEvent('cove:jump-message'));
    }
    onClose();
  }

  async function remove(message: SavedMessage) {
    try {
      if (message.dmId) await api.unsaveDmMessage(message.id);
      else await api.unsaveMessage(message.id);
      setSavedLocal(message.id, false);
      setItems((current) => current?.filter((one) => one.id !== message.id) ?? []);
      window.dispatchEvent(new CustomEvent('cove:saved-changed'));
    } catch (next) {
      toast(next instanceof Error ? next.message : 'Could not remove that message.', 'error');
    }
  }

  return (
    <SidePanel
      label="Saved messages"
      icon={<Bookmark size={16} />}
      title="Saved messages"
      subtitle={
        items === null
          ? 'Loading…'
          : query.trim()
            ? `${shown?.length ?? 0} of ${items.length}`
            : `${items.length} ${items.length === 1 ? 'message' : 'messages'}`
      }
      onClose={onClose}
      toolbar={
        <div className="relative">
          <Search
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500"
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value.slice(0, 80))}
            placeholder="Search the saved list"
            aria-label="Search saved messages"
            className={`${inputClass} h-9 min-h-0 pl-7 pr-7 text-xs`}
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear the search"
              className="absolute right-1 top-1/2 -translate-y-1/2 rounded-[4px] p-1 text-slate-500 hover:text-white"
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
      }
    >
      {error ? (
        <p className="rounded-[4px] bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>
      ) : null}
      {items === null && !error ? (
        <p className="px-1 py-3 text-sm text-slate-500">Loading saved messages…</p>
      ) : null}
      {items?.length === 0 ? (
        <div className="px-2 py-10 text-center">
          <Bookmark size={24} className="mx-auto text-slate-600" />
          <p className="mt-3 text-sm font-medium text-slate-300">Nothing saved yet</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            Hover a message and choose the bookmark to keep a link, a file or a rule here. This
            works in servers and in direct messages.
          </p>
        </div>
      ) : null}
      {items && items.length > 0 && shown?.length === 0 ? (
        <p className="px-2 py-8 text-center text-xs text-slate-500">
          No saved message matches “{query.trim()}”.
        </p>
      ) : null}
      <ul className="space-y-2">
        {shown?.map((message) => (
          <li
            key={message.id}
            className="rounded-[4px] border border-ink-700 bg-ink-850/60 p-3 transition hover:border-ink-600"
          >
            <div className="flex items-center gap-2">
              <Avatar
                name={message.authorName}
                color={message.authorColor}
                size={26}
                src={message.authorAvatarUrl}
              />
              <span className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-200">
                {message.authorName}
              </span>
              <span className="shrink-0 text-[10px] text-slate-600">
                {fullStamp(message.createdAt)}
              </span>
            </div>
            {message.content ? (
              <div className="mt-2 max-h-40 overflow-hidden">
                <MessageText content={message.content} guildId={message.guildId ?? undefined} />
              </div>
            ) : null}
            {message.attachments?.length ? (
              <div className="mt-2 flex flex-wrap items-start gap-1.5">
                {message.attachments.map((file, index) =>
                  file.type === 'image' ? (
                    <img
                      key={`${file.url}-${index}`}
                      src={file.url}
                      alt={file.name || 'Saved picture'}
                      loading="lazy"
                      className="max-h-24 w-auto max-w-full rounded-md border border-ink-700"
                    />
                  ) : (
                    <AttachmentCard key={`${file.url}-${index}`} attachment={file} />
                  ),
                )}
              </div>
            ) : null}
            {!message.content && !message.attachments?.length ? (
              <p className="mt-2 text-xs italic text-slate-500">The message is gone.</p>
            ) : null}
            <div className="mt-2.5 flex items-center gap-2">
              <button
                type="button"
                onClick={() => open(message)}
                className="inline-flex min-w-0 items-center gap-1.5 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-tide-500/50 hover:text-tide-100"
              >
                <ExternalLink size={11} className="shrink-0" />
                <span className="truncate">
                  {message.dmId ? (
                    <>
                      Direct message
                      <span className="text-slate-500"> · {message.dmName}</span>
                    </>
                  ) : (
                    <>
                      #{message.channelName}
                      <span className="text-slate-500"> · {message.guildName}</span>
                    </>
                  )}
                </span>
              </button>
              <button
                type="button"
                onClick={() => void remove(message)}
                className="ml-auto rounded-[4px] p-1 text-slate-500 transition hover:bg-ink-700 hover:text-rose-300"
                title="Remove from saved"
                aria-label="Remove from saved"
              >
                <X size={13} />
              </button>
            </div>
          </li>
        ))}
      </ul>
    </SidePanel>
  );
}
