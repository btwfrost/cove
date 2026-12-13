import { useCallback, useEffect, useState } from 'react';
import { FileText, Pin, X } from 'lucide-react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import { fullStamp } from '../../lib/time';
import type { PinnedMessage } from '../../lib/types';
import { Avatar } from '../ui';

/** One channel's pins. It asks again when anyone pins or unpins. */
export function PinnedPanel({
  channelId,
  canPin,
  onClose,
}: {
  channelId: string;
  canPin: boolean;
  onClose: () => void;
}) {
  const [pins, setPins] = useState<PinnedMessage[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await api.pins(channelId);
      setPins(data.pins);
      setError('');
    } catch (next) {
      setError(next instanceof Error ? next.message : 'Could not load the pins.');
    }
  }, [channelId]);

  useEffect(() => {
    void load();
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ channelId?: string }>).detail;
      if (!detail?.channelId || detail.channelId === channelId) void load();
    };
    window.addEventListener('cove:pins-changed', changed);
    return () => window.removeEventListener('cove:pins-changed', changed);
  }, [channelId, load]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function unpin(message: PinnedMessage) {
    try {
      await api.unpinMessage(message.id);
      setPins((current) => current?.filter((one) => one.id !== message.id) ?? []);
    } catch (next) {
      toast(next instanceof Error ? next.message : 'Could not unpin that message.', 'error');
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
        aria-label="Pinned messages"
        onClick={(event) => event.stopPropagation()}
        className="flex h-full w-full max-w-sm flex-col border-l border-ink-700 bg-ink-850 shadow-panel"
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-ink-700 px-4">
          <Pin size={16} className="text-tide-300" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-white">Pinned messages</h2>
            <p className="text-[11px] text-slate-500">
              {pins === null ? 'Loading…' : `${pins.length} ${pins.length === 1 ? 'pin' : 'pins'}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pinned messages"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            <X size={17} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {error ? (
            <p className="rounded-xl bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>
          ) : null}
          {pins === null && !error ? (
            <p className="px-1 py-3 text-sm text-slate-500">Loading pins…</p>
          ) : null}
          {pins?.length === 0 ? (
            <div className="px-2 py-10 text-center">
              <Pin size={24} className="mx-auto text-slate-600" />
              <p className="mt-3 text-sm font-medium text-slate-300">No pins yet</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                {canPin
                  ? 'Hover a message and choose Pin to keep a rule, link or decision here.'
                  : 'The owner or an admin can pin a message here.'}
              </p>
            </div>
          ) : null}
          <ul className="space-y-2">
            {pins?.map((message) => (
              <li key={message.id} className="rounded-xl border border-ink-700 bg-ink-900/60 p-3">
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
                  {canPin ? (
                    <button
                      type="button"
                      onClick={() => void unpin(message)}
                      title="Unpin message"
                      aria-label="Unpin message"
                      className="rounded-md p-1 text-slate-500 transition hover:bg-ink-700 hover:text-rose-300"
                    >
                      <X size={13} />
                    </button>
                  ) : null}
                </div>
                {message.content ? (
                  <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-300">
                    {message.content}
                  </p>
                ) : null}
                {message.mediaUrl && message.mediaType === 'image' ? (
                  <img
                    src={message.mediaUrl}
                    alt="Pinned picture"
                    loading="lazy"
                    className="mt-2 max-h-40 w-auto max-w-full rounded-lg border border-ink-700"
                  />
                ) : null}
                {message.mediaUrl && message.mediaType === 'file' ? (
                  <a
                    href={message.mediaUrl}
                    download={message.mediaName ?? undefined}
                    className="mt-2 flex items-center gap-2 rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-2 text-xs text-slate-300"
                  >
                    <FileText size={14} className="shrink-0 text-tide-300" />
                    <span className="truncate">{message.mediaName || 'File'}</span>
                  </a>
                ) : null}
                {message.mediaUrl && message.mediaType === 'video' ? (
                  <video
                    src={message.mediaUrl}
                    controls
                    preload="metadata"
                    className="mt-2 max-h-40 w-full rounded-lg border border-ink-700"
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  );
}
