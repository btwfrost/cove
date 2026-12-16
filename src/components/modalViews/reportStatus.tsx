import { useState, type FormEvent } from 'react';
import { Flag } from 'lucide-react';
import { api } from '../../lib/api';
import { closeModal, store, toast, useApp } from '../../lib/store';
import { Button, Field, Modal, inputClass } from '../ui';

const REASONS = [
  ['spam', 'Spam or advertising'],
  ['harassment', 'Harassment or bullying'],
  ['hate', 'Hate speech'],
  ['sexual', 'Sexual content'],
  ['violence', 'Violence or threats'],
  ['scam', 'Scam or phishing'],
  ['other', 'Something else'],
] as const;

export function ReportModal({
  target,
}: {
  target: {
    userId?: string;
    messageId?: string;
    dmMessageId?: string;
    dmId?: string;
    label: string;
  };
}) {
  const [reason, setReason] = useState<(typeof REASONS)[number][0]>('spam');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await api.report({
        userId: target.userId,
        messageId: target.messageId,
        dmMessageId: target.dmMessageId,
        dmId: target.dmId,
        reason,
        note: note.trim() || undefined,
      });
      toast('Report sent. The operator will see it.', 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send the report.', 'error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Report"
      subtitle={`Tell the operator what is wrong with ${target.label}. This is private.`}
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Reason">
          <div className="grid gap-1.5">
            {REASONS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setReason(value)}
                className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
                  reason === value
                    ? 'border-tide-500/60 bg-tide-500/10 text-tide-100'
                    : 'border-ink-600 text-slate-300 hover:border-ink-500'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>

        <Field label="Anything else" hint={`${note.length} / 500`}>
          <textarea
            className={`${inputClass} min-h-[70px] resize-none`}
            value={note}
            onChange={(event) => setNote(event.target.value.slice(0, 500))}
            maxLength={500}
            rows={3}
            placeholder="Optional. Times, names, what happened."
          />
        </Field>

        <p className="text-[11px] leading-relaxed text-slate-500">
          Five reports an hour is the limit. Abuse of this button breaks the rules.
        </p>

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            <Flag size={15} /> {busy ? 'Sending…' : 'Send report'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const STATUS_EMOJI = ['😀', '🎮', '🎧', '💻', '📚', '☕', '🏃', '✨'];

export function CustomStatusModal() {
  const user = useApp((state) => state.user);
  const [emoji, setEmoji] = useState(user?.customStatus?.emoji ?? '');
  const [text, setText] = useState(user?.customStatus?.text ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hasStatus = Boolean(user?.customStatus?.text || user?.customStatus?.emoji);

  async function save(wanted = { emoji, text }) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { user: updated } = await api.updateMe({
        customStatusText: wanted.text.trim(),
        customStatusEmoji: wanted.emoji.trim(),
      });
      store.set((state) => ({
        user: state.user?.id === updated.id ? { ...state.user, ...updated } : state.user,
        guilds: state.guilds.map((guild) => ({
          ...guild,
          members: guild.members.map((member) =>
            member.id === updated.id ? { ...member, ...updated, role: member.role } : member,
          ),
        })),
      }));
      toast(
        updated.customStatus ? 'Custom status saved.' : 'Custom status cleared.',
        'success',
      );
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your status.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Set custom status"
      subtitle="Show a short message or emoji under your name."
      width="max-w-sm"
      onClose={closeModal}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        className="space-y-4"
      >
        <div>
          <span className="mb-2 block text-xs font-bold uppercase tracking-[0.02em] text-[#b5bac1]">
            Status
          </span>
          <div className="flex gap-2">
            <input
              aria-label="Status emoji"
              value={emoji}
              onChange={(event) => setEmoji(event.target.value)}
              placeholder="😀"
              maxLength={32}
              className="w-16 shrink-0 rounded-[3px] border border-ink-900 bg-ink-900 px-1 py-2.5 text-center text-lg text-[#dbdee1] placeholder:text-ink-500 transition focus:border-tide-400 focus:outline-none focus:ring-1 focus:ring-tide-400"
            />
            <input
              aria-label="Status text"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="What's happening?"
              maxLength={128}
              className={`${inputClass} min-w-0`}
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5" aria-label="Pick an emoji">
          {STATUS_EMOJI.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-label={`Use ${choice}`}
              aria-pressed={emoji === choice}
              onClick={() => setEmoji(choice)}
              className={`h-8 w-8 rounded-lg border text-lg transition ${
                emoji === choice
                  ? 'border-tide-400 bg-tide-500/20'
                  : 'border-ink-700 bg-ink-900/60 hover:border-ink-500'
              }`}
            >
              {choice}
            </button>
          ))}
        </div>

        <p className="text-[11px] leading-relaxed text-ink-400">
          Up to 128 characters. Leave both boxes empty and save to clear it.
        </p>

        {error ? (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {hasStatus ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void save({ emoji: '', text: '' })}
            >
              Clear status
            </Button>
          ) : (
            <span />
          )}
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="subtle" onClick={closeModal}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
