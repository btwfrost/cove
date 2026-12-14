import { useCallback, useEffect, useState } from 'react';
import { Bookmark, ExternalLink, X } from 'lucide-react';
import { api } from '../../lib/api';
import { rememberJump } from '../../lib/jump';
import { setActiveChannel, setSavedLocal, toast } from '../../lib/store';
import { fullStamp } from '../../lib/time';
import type { SavedMessage } from '../../lib/types';
import { Avatar } from '../ui';
import { MessageText } from '../../lib/text';
import { AttachmentCard } from './attachmentCard';

/**
 * Every message this person kept. A saved message can sit in any server, so
 * each row names its channel and can open it.
 */
export function SavedPanel({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<SavedMessage[] | null>(null);
  const [error, setError] = useState('');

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

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function open(message: SavedMessage) {
    rememberJump(message.channelId, message.id);
    setActiveChannel(message.guildId, message.channelId);
    // The same channel changes no state, so tell the open list to look now.
    window.dispatchEvent(new CustomEvent('cove:jump-message'));
    onClose();
  }

  async function remove(message: SavedMessage) {
    try {
      await api.unsaveMessage(message.id);
      setSavedLocal(message.id, false);
      setItems((current) => current?.filter((one) => one.id !== message.id) ?? []);
      window.dispatchEvent(new CustomEvent('cove:saved-changed'));
    } catch (next) {
      toast(next instanceof Error ? next.message : 'Could not remove that message.', 'error');
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]"
      onClick={onClose}
      role="presentation"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Saved messages"
        onClick={(event) => event.stopPropagation()}
        className="flex h-full w-full max-w-sm flex-col border-l border-ink-700 bg-ink-850 pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] shadow-panel"
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-ink-700 px-4">
          <Bookmark size={16} className="text-tide-300" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-white">Saved messages</h2>
            <p className="text-[11px] text-slate-500">
              {items === null
                ? 'Loading…'
                : `${items.length} ${items.length === 1 ? 'message' : 'messages'}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close saved messages"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            <X size={17} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
          {error ? (
            <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>
          ) : null}
          {items === null && !error ? (
            <p className="px-1 py-3 text-sm text-slate-500">Loading saved messages…</p>
          ) : null}
          {items?.length === 0 ? (
            <div className="px-2 py-10 text-center">
              <Bookmark size={24} className="mx-auto text-slate-600" />
              <p className="mt-3 text-sm font-medium text-slate-300">Nothing saved yet</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                Hover a message and choose the bookmark to keep a link, a file or a rule here.
              </p>
            </div>
          ) : null}
          <ul className="space-y-2">
            {items?.map((message) => (
              <li
                key={message.id}
                className="rounded-xl border border-ink-700 bg-ink-900/60 p-3 transition hover:border-ink-600"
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
                    <MessageText content={message.content} guildId={message.guildId} />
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
                          className="max-h-24 w-auto max-w-full rounded-lg border border-ink-700"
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
                    className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-tide-500/50 hover:text-tide-100"
                  >
                    <ExternalLink size={11} />
                    #{message.channelName}
                    <span className="text-slate-500">· {message.guildName}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(message)}
                    className="ml-auto rounded-md p-1 text-slate-500 transition hover:bg-ink-700 hover:text-rose-300"
                    title="Remove from saved"
                    aria-label="Remove from saved"
                  >
                    <X size={13} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  );
}
