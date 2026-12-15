import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, Send } from 'lucide-react';
import { api } from '../lib/api';
import { toast, useApp } from '../lib/store';
import { Button, Field, Logo, inputClass } from './ui';

const TOPICS = [
  ['privacy', 'Privacy: a copy of my data, a correction, or deletion'],
  ['rules', 'Rules: report something, or ask about a decision'],
  ['terms', 'Terms: a question about the terms of service'],
  ['security', 'Security: a bug or a break-in'],
  ['other', 'Something else'],
] as const;

export function ContactPage() {
  const [topic, setTopic] = useState<(typeof TOPICS)[number][0]>('privacy');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const supportEmail = useApp((state) => state.supportEmail);
  const operatorName = useApp((state) => state.operatorName);

  useEffect(() => {
    document.title = 'Contact the operator — Cove';
    window.scrollTo(0, 0);
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await api.contact({ topic, message: message.trim() });
      setSent(true);
      setMessage('');
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Could not send the message.';
      toast(text === 'Sign in first.' ? 'Sign in first, then send the message.' : text, 'error');
    }
    setBusy(false);
  }

  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-10 sm:px-8">
      <div className="mx-auto w-full max-w-3xl">
        <div className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <Logo size={30} />
        </div>

        <h1 className="mt-8 font-display text-3xl font-semibold tracking-tight text-white">
          Contact the operator
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          This instance is run by {operatorName}, the data controller. This is a private message
          that only the operator can read. No other user can see it, and it is never shown on your
          profile. You can also write to{' '}
          <a
            className="text-slate-200 underline decoration-slate-600 hover:text-white"
            href={`mailto:${supportEmail}`}
          >
            {supportEmail}
          </a>
          .
        </p>

        {sent ? (
          <div className="mt-8 rounded-2xl border border-tide-500/40 bg-tide-500/10 p-5">
            <p className="text-sm font-semibold text-tide-100">Message sent.</p>
            <p className="mt-1 text-sm leading-relaxed text-slate-300">
              The operator reads it and answers when there is something to say. Data requests are
              handled within 30 days, as the privacy notice says.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button type="button" variant="ghost" onClick={() => setSent(false)}>
                Send another message
              </Button>
              <a
                href="/"
                className="inline-flex items-center rounded-[3px] bg-tide-400 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-tide-500"
              >
                Back to Cove
              </a>
            </div>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-8 space-y-4">
            <Field label="Topic">
              <div className="grid gap-1.5">
                {TOPICS.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setTopic(value)}
                    className={`rounded-xl border px-3 py-2 text-left text-sm transition ${
                      topic === value
                        ? 'border-tide-500/60 bg-tide-500/10 text-tide-100'
                        : 'border-ink-600 text-slate-300 hover:border-ink-500'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </Field>

            <Field label="Your message" hint={`${message.length} / 4000`}>
              <textarea
                className={`${inputClass} min-h-[140px] resize-y`}
                value={message}
                onChange={(event) => setMessage(event.target.value.slice(0, 4000))}
                maxLength={4000}
                rows={6}
                required
                placeholder="Say what happened, with dates and usernames if they matter."
              />
            </Field>

            <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-3 text-[11px] leading-relaxed text-slate-500">
              You must be signed in to send this, so the operator can answer you and so the form
              cannot be flooded. Messages are limited to three a day. This is not a public support
              desk: use the Report button for a person or a message, so the evidence is saved too.
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-3 text-xs text-slate-500">
                <a href="/rules" className="hover:text-slate-200">
                  Rules
                </a>
                <a href="/terms" className="hover:text-slate-200">
                  Terms
                </a>
                <a href="/privacy" className="hover:text-slate-200">
                  Privacy
                </a>
              </div>
              <Button type="submit" disabled={busy || message.trim().length < 10}>
                <Send size={15} /> {busy ? 'Sending…' : 'Send privately'}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
