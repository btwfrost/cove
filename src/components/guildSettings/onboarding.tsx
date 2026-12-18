import { useEffect, useState } from 'react';
import { Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { toast, useApp } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Button, Field, inputClass } from '../ui';

type RuleDraft = { title: string; description: string };
type QuestionDraft = { prompt: string; options: string };

function splitOptions(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Server rules, join questions and the membership screening switch. */
export function OnboardingSettings({ guild }: { guild: Guild }) {
  const myId = useApp((state) => state.user?.id);
  const [loading, setLoading] = useState(true);
  const [screening, setScreening] = useState(false);
  const [rules, setRules] = useState<RuleDraft[]>([]);
  const [savedRules, setSavedRules] = useState<RuleDraft[]>([]);
  const [questions, setQuestions] = useState<QuestionDraft[]>([]);
  const [savedQuestions, setSavedQuestions] = useState<QuestionDraft[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const canEdit =
    guild.role === 'owner' ||
    guild.role === 'admin' ||
    Boolean(guild.members.find((member) => member.id === myId)?.permissions?.includes('manageGuild'));

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api
      .guildOnboarding(guild.id)
      .then((data) => {
        if (!alive) return;
        setScreening(Boolean(data.screeningEnabled));
        const nextRules = data.rules.map((rule) => ({
          title: rule.title,
          description: rule.description ?? '',
        }));
        const nextQuestions = data.questions.map((question) => ({
          prompt: question.prompt,
          options: question.options.join('\n'),
        }));
        setRules(nextRules);
        setSavedRules(nextRules);
        setQuestions(nextQuestions);
        setSavedQuestions(nextQuestions);
      })
      .catch((error) => {
        if (alive) {
          toast(error instanceof Error ? error.message : 'Could not load onboarding.', 'error');
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [guild.id]);

  async function toggleScreening() {
    if (busy || !canEdit) return;
    const next = !screening;
    setBusy('screening');
    try {
      const data = await api.setScreening(guild.id, next);
      setScreening(Boolean(data.screeningEnabled));
      toast(
        data.screeningEnabled
          ? 'New members now accept the rules before posting.'
          : 'Membership screening is off.',
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change screening.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function saveRules() {
    if (busy || !canEdit) return;
    if (rules.some((rule) => rule.title.trim().length === 0)) {
      toast('Give every rule a title, or remove the empty rule.', 'error');
      return;
    }
    setBusy('rules');
    try {
      const { rules: saved } = await api.saveOnboardingRules(
        guild.id,
        rules.map((rule) => ({ title: rule.title.trim(), description: rule.description.trim() })),
      );
      const next = saved.map((rule) => ({ title: rule.title, description: rule.description ?? '' }));
      setRules(next);
      setSavedRules(next);
      toast('Server rules saved. Members must accept them again.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the rules.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function saveQuestions() {
    if (busy || !canEdit) return;
    const payload: { prompt: string; options: string[] }[] = [];
    for (const [index, question] of questions.entries()) {
      const prompt = question.prompt.trim();
      const options = splitOptions(question.options);
      if (!prompt) {
        toast(`Question ${index + 1} needs a prompt.`, 'error');
        return;
      }
      if (options.length < 2 || options.length > 6) {
        toast(`Question ${index + 1} needs 2 to 6 answers, one per line.`, 'error');
        return;
      }
      payload.push({ prompt, options });
    }
    setBusy('questions');
    try {
      const { questions: saved } = await api.saveOnboardingQuestions(guild.id, payload);
      const next = saved.map((question) => ({
        prompt: question.prompt,
        options: question.options.join('\n'),
      }));
      setQuestions(next);
      setSavedQuestions(next);
      toast('Join questions saved. Members must accept them again.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the questions.', 'error');
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <p className="text-sm text-slate-400">Loading onboarding…</p>;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
          <ShieldCheck size={18} /> Onboarding &amp; screening
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          New members see this server&apos;s rules and join questions when they arrive. With
          membership screening on, plain members must accept the rules before they can post or join
          voice. Saving rules or questions resets every acceptance.
        </p>
      </div>

      <div className="flex items-start justify-between gap-4 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white">
            Require members to accept the rules
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            Members can still read channels before they accept.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={screening}
          aria-label="Require members to accept the rules"
          disabled={!canEdit || busy !== null}
          onClick={() => void toggleScreening()}
          className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${
            screening ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition ${
              screening ? 'left-[22px]' : 'left-0.5'
            }`}
          />
        </button>
      </div>

      <section className="space-y-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">Server rules</h3>
            <p className="text-xs text-slate-500">
              A short title and an optional line of detail for each rule. Up to 20 rules.
            </p>
          </div>
          {canEdit ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() => setRules((current) => [...current, { title: '', description: '' }])}
            >
              <Plus size={14} /> Add rule
            </Button>
          ) : null}
        </div>
        {rules.length === 0 ? (
          <p className="text-xs text-slate-500">No rules yet.</p>
        ) : (
          rules.map((rule, index) => (
            <div
              key={index}
              className="space-y-2 rounded-md border border-ink-700/70 bg-ink-800/60 p-2.5"
            >
              <Field label={`Rule ${index + 1} title`}>
                <input
                  className={inputClass}
                  value={rule.title}
                  disabled={!canEdit}
                  maxLength={80}
                  placeholder="Be kind"
                  aria-label={`Rule ${index + 1} title`}
                  onChange={(event) =>
                    setRules((current) =>
                      current.map((entry, at) =>
                        at === index ? { ...entry, title: event.target.value } : entry,
                      ),
                    )
                  }
                />
              </Field>
              <Field label="Details" hint="optional">
                <input
                  className={inputClass}
                  value={rule.description}
                  disabled={!canEdit}
                  maxLength={200}
                  placeholder="Treat everyone with respect."
                  aria-label={`Rule ${index + 1} details`}
                  onChange={(event) =>
                    setRules((current) =>
                      current.map((entry, at) =>
                        at === index ? { ...entry, description: event.target.value } : entry,
                      ),
                    )
                  }
                />
              </Field>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() =>
                    setRules((current) => current.filter((_, at) => at !== index))
                  }
                  className="flex items-center gap-1 text-xs text-rose-300 transition hover:text-rose-200"
                >
                  <Trash2 size={12} /> Remove rule
                </button>
              ) : null}
            </div>
          ))
        )}
        {canEdit ? (
          <Button
            type="button"
            disabled={busy !== null || JSON.stringify(rules) === JSON.stringify(savedRules)}
            onClick={() => void saveRules()}
          >
            {busy === 'rules' ? 'Saving…' : 'Save rules'}
          </Button>
        ) : null}
      </section>

      <section className="space-y-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">Join questions</h3>
            <p className="text-xs text-slate-500">
              Ask up to 5 questions. Members pick one answer for each when they accept the rules.
            </p>
          </div>
          {canEdit ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() =>
                setQuestions((current) => [...current, { prompt: '', options: '' }])
              }
            >
              <Plus size={14} /> Add question
            </Button>
          ) : null}
        </div>
        {questions.length === 0 ? (
          <p className="text-xs text-slate-500">No join questions yet.</p>
        ) : (
          questions.map((question, index) => (
            <div
              key={index}
              className="space-y-2 rounded-md border border-ink-700/70 bg-ink-800/60 p-2.5"
            >
              <Field label={`Question ${index + 1}`}>
                <input
                  className={inputClass}
                  value={question.prompt}
                  disabled={!canEdit}
                  maxLength={120}
                  placeholder="What brings you here?"
                  aria-label={`Question ${index + 1} prompt`}
                  onChange={(event) =>
                    setQuestions((current) =>
                      current.map((entry, at) =>
                        at === index ? { ...entry, prompt: event.target.value } : entry,
                      ),
                    )
                  }
                />
              </Field>
              <Field label="Answers" hint="one per line, 2 to 6">
                <textarea
                  className={`${inputClass} min-h-[72px] resize-y`}
                  value={question.options}
                  disabled={!canEdit}
                  placeholder={'Meeting friends\nLearning\nJust browsing'}
                  aria-label={`Question ${index + 1} answers`}
                  onChange={(event) =>
                    setQuestions((current) =>
                      current.map((entry, at) =>
                        at === index ? { ...entry, options: event.target.value } : entry,
                      ),
                    )
                  }
                />
              </Field>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() =>
                    setQuestions((current) => current.filter((_, at) => at !== index))
                  }
                  className="flex items-center gap-1 text-xs text-rose-300 transition hover:text-rose-200"
                >
                  <Trash2 size={12} /> Remove question
                </button>
              ) : null}
            </div>
          ))
        )}
        {canEdit ? (
          <Button
            type="button"
            disabled={busy !== null || JSON.stringify(questions) === JSON.stringify(savedQuestions)}
            onClick={() => void saveQuestions()}
          >
            {busy === 'questions' ? 'Saving…' : 'Save questions'}
          </Button>
        ) : null}
      </section>

      {!canEdit ? (
        <p className="text-xs text-slate-500">
          Only staff with the manage server permission can change onboarding.
        </p>
      ) : null}
    </div>
  );
}
