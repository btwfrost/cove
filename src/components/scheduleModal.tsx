import { useEffect, useState, type FormEvent } from 'react';
import { Clock, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { closeModal, toast } from '../lib/store';
import type { ScheduledMessage } from '../lib/types';
import { Modal, inputClass } from './ui';

function defaultWhen() {
  const date = new Date(Date.now() + 10 * 60_000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** Schedules a text message for a channel or a direct conversation. */
export function ScheduleModal({
  scope,
  targetId,
  initial,
}: {
  scope: 'channel' | 'dm';
  targetId: string;
  initial: string;
}) {
  const [content, setContent] = useState(initial);
  const [when, setWhen] = useState(defaultWhen);
  const [busy, setBusy] = useState(false);
  const [list, setList] = useState<ScheduledMessage[] | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .scheduled()
      .then((result) => {
        if (!alive) return;
        setList(result.scheduled.filter((item) => item.scope === scope && item.targetId === targetId));
      })
      .catch(() => {
        if (alive) setList([]);
      });
    return () => {
      alive = false;
    };
  }, [scope, targetId]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const text = content.trim();
    if (!text) {
      toast('Write a message first.', 'error');
      return;
    }
    const sendAt = new Date(when).getTime();
    if (!Number.isFinite(sendAt) || sendAt < Date.now() + 1000) {
      toast('Pick a time at least a second from now.', 'error');
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const { scheduled } = await api.scheduleMessage({ scope, targetId, content: text, sendAt });
      setList((current) => [...(current ?? []), scheduled].sort((a, b) => a.sendAt - b.sendAt));
      window.dispatchEvent(new CustomEvent('cove:clear-composer', { detail: { scope, targetId } }));
      toast(`Scheduled for ${new Date(sendAt).toLocaleString()}.`, 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not schedule that message.', 'error');
    }
    setBusy(false);
  }

  async function cancel(id: string) {
    try {
      await api.cancelScheduled(id);
      setList((current) => (current ?? []).filter((item) => item.id !== id));
      toast('Scheduled message canceled.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not cancel that message.', 'error');
    }
  }

  return (
    <Modal
      title="Schedule a message"
      subtitle="It sends at the time you pick. You can cancel it before then."
      onClose={closeModal}
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-3">
        <textarea
          className={`${inputClass} min-h-[84px] resize-y`}
          rows={3}
          maxLength={4000}
          value={content}
          onChange={(event) => setContent(event.target.value)}
          placeholder="Write the message"
          aria-label="Scheduled message text"
        />
        <div>
          <label
            htmlFor="schedule-when"
            className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
          >
            When to send
          </label>
          <input
            id="schedule-when"
            type="datetime-local"
            value={when}
            onChange={(event) => setWhen(event.target.value)}
            className={inputClass}
          />
          <p className="mt-1 text-[11px] text-slate-500">
            Text only. The message appears as if you sent it at that time.
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={closeModal}
            className="rounded-[4px] border border-ink-600 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:text-white"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="flex items-center gap-1.5 rounded-[4px] bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:opacity-50"
          >
            <Clock size={13} /> {busy ? 'Scheduling…' : 'Schedule'}
          </button>
        </div>
      </form>

      <div className="mt-4">
        <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Scheduled in this conversation
        </p>
        {list === null ? (
          <p className="text-xs text-slate-500">Loading…</p>
        ) : list.length === 0 ? (
          <p className="text-xs text-slate-500">No scheduled messages here.</p>
        ) : (
          <ul className="space-y-1.5">
            {list.map((item) => (
              <li
                key={item.id}
                className="flex items-start gap-2 rounded-lg border border-ink-700 bg-ink-900/50 px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] text-tide-200">
                    {new Date(item.sendAt).toLocaleString()}
                  </p>
                  <p className="truncate text-xs text-slate-300">{item.content}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void cancel(item.id)}
                  aria-label="Cancel scheduled message"
                  title="Cancel scheduled message"
                  className="rounded p-1 text-slate-400 transition hover:bg-ink-700 hover:text-rose-200"
                >
                  <Trash2 size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
