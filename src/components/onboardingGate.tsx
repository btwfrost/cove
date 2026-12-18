import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { store, toast, useApp } from '../lib/store';
import type { GuildOnboarding } from '../lib/types';
import { Button } from './ui';

/**
 * The server rules screen for a member who has not accepted the rules yet.
 * It opens when the member enters a screened server and can be reopened from
 * the posting banner after choosing "Not now". When review is on, the screen
 * shows a waiting state until a moderator approves the request.
 */
export function OnboardingGate() {
  const guild = useApp(
    (state) => state.guilds.find((entry) => entry.id === state.activeGuildId) ?? null,
  );
  const required = Boolean(guild?.screeningRequired);
  const guildReviewPending = guild?.reviewPending;
  const guildId = guild?.id ?? null;
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<GuildOnboarding | null>(null);
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!required || !guildId) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setError(null);
  }, [required, guildId]);

  useEffect(() => {
    function onOpen() {
      if (required) setOpen(true);
    }
    window.addEventListener('cove:open-onboarding', onOpen);
    return () => window.removeEventListener('cove:open-onboarding', onOpen);
  }, [required]);

  useEffect(() => {
    if (!open || !guildId) return;
    let alive = true;
    setLoading(true);
    api
      .guildOnboarding(guildId)
      .then((loaded) => {
        if (!alive) return;
        setData(loaded);
        setAnswers(loaded.answers ?? {});
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not load the rules.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, guildId, guildReviewPending]);

  if (!required || !guild || !guildId || !open) return null;

  const rules = data?.rules ?? [];
  const questions = data?.questions ?? [];
  const pending =
    guild.reviewPending === true ||
    (guild.reviewPending === undefined && Boolean(data?.pending));
  const allAnswered = questions.every((question) => {
    const choice = answers[question.id];
    return Number.isInteger(choice) && choice >= 0 && choice < question.options.length;
  });
  const ready = Boolean(data) && rules.length > 0 && allAnswered;

  async function accept() {
    if (!guildId || busy || !ready) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.acceptOnboarding(
        guildId,
        questions.map((question) => ({
          questionId: question.id,
          optionIndex: answers[question.id],
        })),
      );
      if (result.pending) {
        setData((current) => (current ? { ...current, pending: true } : current));
        store.set((state) => ({
          guilds: state.guilds.map((entry) =>
            entry.id === guildId
              ? { ...entry, screeningRequired: true, reviewPending: true }
              : entry,
          ),
        }));
        toast('Join request sent. A moderator will review your answers.', 'success');
        setBusy(false);
        return;
      }
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guildId
            ? { ...entry, screeningRequired: false, reviewPending: false }
            : entry,
        ),
      }));
      setOpen(false);
      toast('Rules accepted. You can post now.', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your answers.');
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/65 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Welcome to ${guild.name}`}
        className="max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-xl border border-ink-700 bg-ink-800 p-5 shadow-panel"
      >
        <div className="flex items-center gap-2 text-tide-300">
          <ShieldCheck size={18} />
          <p className="text-[11px] font-semibold uppercase tracking-[0.02em]">
            {pending ? 'Membership review' : 'Server rules'}
          </p>
        </div>
        <h2 className="mt-1 text-lg font-semibold text-white">
          {pending ? 'Waiting for approval' : `Welcome to ${guild.name}`}
        </h2>
        <p className="mt-1 text-sm text-slate-400">
          {pending
            ? `Your answers are with the staff of ${guild.name}. You can read channels while you wait. Posting turns on after approval.`
            : 'Read the rules and answer the questions to join the conversation.'}
        </p>
        {pending ? null : (
          <>
            {loading && !data ? (
              <p className="mt-4 text-sm text-slate-400">Loading the rules…</p>
            ) : null}
            {rules.length > 0 ? (
              <ol className="mt-4 space-y-3">
                {rules.map((rule, index) => (
                  <li
                    key={rule.id}
                    className="rounded-lg border border-ink-700 bg-ink-900/50 p-3"
                  >
                    <p className="text-sm font-semibold text-white">
                      <span className="mr-1.5 text-ink-400">{index + 1}.</span>
                      {rule.title}
                    </p>
                    {rule.description ? (
                      <p className="mt-0.5 text-xs leading-relaxed text-slate-400">
                        {rule.description}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : null}
            {questions.length > 0 ? (
              <div className="mt-5 space-y-4">
                {questions.map((question, questionIndex) => (
                  <fieldset key={question.id}>
                    <legend className="text-sm font-medium text-[#dbdee1]">
                      {question.prompt}
                    </legend>
                    <div className="mt-2 space-y-1.5">
                      {question.options.map((option, optionIndex) => (
                        <label
                          key={option}
                          className="flex cursor-pointer items-center gap-2 rounded-md border border-ink-700 bg-ink-900/40 px-2.5 py-2 text-sm text-slate-300 transition hover:border-tide-400/50"
                        >
                          <input
                            type="radio"
                            name={`onboarding-${question.id}-${questionIndex}`}
                            checked={answers[question.id] === optionIndex}
                            onChange={() =>
                              setAnswers((current) => ({
                                ...current,
                                [question.id]: optionIndex,
                              }))
                            }
                            className="accent-tide-400"
                          />
                          {option}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ))}
              </div>
            ) : null}
          </>
        )}
        {error ? (
          <p
            role="alert"
            className="mt-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            {error}
          </p>
        ) : null}
        <div className="mt-5 flex items-center justify-end gap-2">
          {pending ? (
            <Button type="button" onClick={() => setOpen(false)}>
              Close
            </Button>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Not now
              </Button>
              <Button type="button" disabled={busy || !ready} onClick={() => void accept()}>
                {busy ? 'Saving…' : 'Accept rules'}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
