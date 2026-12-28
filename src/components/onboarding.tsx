import { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import { api } from '../lib/api';
import { openModal, useApp } from '../lib/store';

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string) {
  try {
    localStorage.setItem(key, '1');
  } catch {
    /* storage can be full or blocked */
  }
}

type Step = { label: string; done: boolean; action?: string; run?: () => void };

/** A short checklist for a new account. Hide remembers the choice on this device. */
export function Onboarding() {
  const user = useApp((state) => state.user);
  const guilds = useApp((state) => state.guilds);
  const messages = useApp((state) => state.messages);
  const dmMessages = useApp((state) => state.dmMessages);
  const [, bump] = useState(0);

  useEffect(() => {
    const refresh = () => bump((value) => value + 1);
    window.addEventListener('cove:onboard', refresh);
    return () => window.removeEventListener('cove:onboard', refresh);
  }, []);

  if (!user) return null;
  const hidden = `cove:onboard-hidden:${user.id}`;
  if (user.onboardingDismissed || readFlag(hidden)) return null;
  // Only a new account meets the checklist. An account that has been here for
  // a month does not need to be told how to send a message.
  const month = 30 * 24 * 60 * 60 * 1000;
  if (!user.joinedAt || Date.now() - user.joinedAt > month) return null;

  const steps: Step[] = [
    {
      label: 'Add a picture',
      done: Boolean(user.avatarUrl),
      action: 'Open settings',
      run: () => window.location.assign('/settings/account'),
    },
    {
      label: 'Send your first message',
      done:
        Boolean(user.hasSentMessage) ||
        Object.values(messages).some((list) =>
          list.some((message) => message.authorId === user.id && !message.pending),
        ) ||
        Object.values(dmMessages).some((list) =>
          list.some((message) => message.authorId === user.id && !message.pending),
        ),
      action: 'Write one',
      run: () => document.querySelector<HTMLTextAreaElement>('textarea')?.focus(),
    },
    { label: 'Join a voice room', done: readFlag(`cove:onboard-voice:${user.id}`) },
    {
      label: 'Find a community',
      done: guilds.length > 1,
      action: 'Browse servers',
      run: () => window.location.assign('/servers'),
    },
    {
      // A chat app with one person in it is quiet. The last step is the one
      // that makes the place useful: bring somebody in.
      label: 'Invite someone',
      done: Boolean(user.hasInvited),
      action: 'Invite',
      run: () => openModal({ kind: 'invite' }),
    },
  ];
  const done = steps.filter((step) => step.done).length;
  if (done === steps.length) return null;

  return (
    <div data-onboarding-card className="mx-3 mt-3 shrink-0 rounded-lg border border-ink-650 bg-ink-750/80 px-3 py-2.5 sm:mx-5">
      <div className="flex items-center gap-2">
        <span className="font-display text-sm font-semibold tracking-wide text-white">Get started</span>
        <span className="text-[11px] text-slate-500">
          {done} of {steps.length} done
        </span>
        <button
          type="button"
          onClick={() => {
            writeFlag(hidden);
            // The account flag hides it on every other device too. A failed
            // request still leaves the local flag in place.
            void api.dismissOnboarding().catch(() => undefined);
            bump((value) => value + 1);
          }}
          title="Hide the checklist"
          aria-label="Hide the checklist"
          className="ml-auto rounded p-1 text-slate-500 transition hover:bg-ink-700 hover:text-white"
        >
          <X size={14} />
        </button>
      </div>
      <ul className="onboarding-grid mt-2 grid items-center gap-1 sm:grid-cols-2">
        {steps.map((step) => (
          <li key={step.label} className="flex min-w-0 items-center gap-2 rounded-lg px-1 py-1">
            <span
              aria-hidden="true"
              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                step.done
                  ? 'border-tide-400/60 bg-tide-400/15 text-tide-300'
                  : 'border-ink-600 text-transparent'
              }`}
            >
              <Check size={10} strokeWidth={3} />
            </span>
            <span
              className={`truncate text-xs ${step.done ? 'text-slate-500 line-through' : 'text-slate-300'}`}
            >
              {step.label}
            </span>
            {!step.done && step.action ? (
              <button
                type="button"
                onClick={step.run}
                className="ml-auto shrink-0 text-[11px] font-medium text-tide-300 transition hover:text-tide-200"
              >
                {step.action}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
