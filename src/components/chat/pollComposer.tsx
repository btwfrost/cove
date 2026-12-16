import { useState } from 'react';
import { BarChart3, X } from 'lucide-react';
import { createPoll } from '../../lib/chat';

/** The poll builder that drops down above the channel message box. */
export function PollComposer({
  channelId,
  onClose,
}: {
  channelId: string;
  onClose: () => void;
}) {
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [duration, setDuration] = useState(24);
  const [sending, setSending] = useState(false);

  function setOption(index: number, text: string) {
    setOptions((current) => current.map((option, i) => (i === index ? text : option)));
  }

  async function submit() {
    const cleanQuestion = question.trim();
    const cleanOptions = options.map((option) => option.trim()).filter(Boolean);
    if (!cleanQuestion) return;
    if (cleanOptions.length < 2) return;
    if (sending) return;
    setSending(true);
    const sent = await createPoll(channelId, cleanQuestion, cleanOptions, duration);
    if (sent) onClose();
    setSending(false);
  }

  return (
    <div className="mb-1.5 rounded-lg border border-ink-700 bg-ink-800 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[#f2f3f5]">
          <BarChart3 size={15} className="text-tide-300" /> Create poll
        </span>
        <button
          type="button"
          onClick={onClose}
          title="Close poll builder"
          aria-label="Close poll builder"
          className="rounded p-0.5 text-ink-400 transition hover:text-white"
        >
          <X size={15} />
        </button>
      </div>
      <input
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
        maxLength={300}
        placeholder="Ask a question"
        aria-label="Poll question"
        className="w-full rounded-md border border-ink-600 bg-ink-750 px-2.5 py-1.5 text-[14px] text-[#dbdee1] placeholder:text-ink-500 focus:border-tide-400 focus:outline-none"
      />
      <div className="mt-2 space-y-1.5">
        {options.map((option, index) => (
          <div key={index} className="flex items-center gap-1.5">
            <input
              value={option}
              onChange={(event) => setOption(index, event.target.value)}
              maxLength={55}
              placeholder={`Answer ${index + 1}`}
              aria-label={`Answer ${index + 1}`}
              className="min-w-0 flex-1 rounded-md border border-ink-600 bg-ink-750 px-2.5 py-1.5 text-[13px] text-[#dbdee1] placeholder:text-ink-500 focus:border-tide-400 focus:outline-none"
            />
            {options.length > 2 ? (
              <button
                type="button"
                onClick={() => setOptions((current) => current.filter((_, i) => i !== index))}
                title="Remove answer"
                aria-label={`Remove answer ${index + 1}`}
                className="rounded p-1 text-ink-400 transition hover:text-white"
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
        ))}
      </div>
      {options.length < 10 ? (
        <button
          type="button"
          onClick={() => setOptions((current) => [...current, ''])}
          className="mt-1.5 text-[12px] font-medium text-tide-300 hover:text-tide-200"
        >
          + Add answer
        </button>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-1.5 text-[12px] text-[#b5bac1]">
          Poll length
          <select
            value={duration}
            onChange={(event) => setDuration(Number(event.target.value))}
            aria-label="Poll length"
            className="rounded-md border border-ink-600 bg-ink-750 px-2 py-1 text-[12px] text-[#dbdee1] focus:border-tide-400 focus:outline-none"
          >
            <option value={1}>1 hour</option>
            <option value={24}>1 day</option>
            <option value={72}>3 days</option>
            <option value={168}>1 week</option>
            <option value={0}>No end time</option>
          </select>
        </label>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-2.5 py-1.5 text-[12px] font-medium text-[#b5bac1] transition hover:bg-ink-700 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={
              sending ||
              !question.trim() ||
              options.filter((option) => option.trim()).length < 2
            }
            className="rounded-md bg-tide-400 px-3 py-1.5 text-[12px] font-semibold text-white transition hover:bg-tide-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {sending ? 'Posting…' : 'Post poll'}
          </button>
        </div>
      </div>
    </div>
  );
}
