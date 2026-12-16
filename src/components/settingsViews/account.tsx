import { useState } from 'react';
import { api } from '../../lib/api';
import { ACCENTS, applyAccent, toast, useApp } from '../../lib/store';
import { Button, Field, inputClass } from '../ui';
import { PlanCard } from '../support';
import { VoiceControls } from '../voiceControls';
import { MicTest } from '../micMeter';
import { LimitsCard } from '../limits';
import { readAppearance } from '../../lib/appearanceSync';
import { THEMES } from '../../lib/theme';
import { RecoveryCodesPanel } from './recoveryCodes';
import { AccountSecurity } from './accountSecurity';
import { UpdateCard } from './developerLegal';

export function Account() {
  const user = useApp((state) => state.user)!;
  const themeAccent =
    THEMES.find((theme) => theme.id === readAppearance().theme)?.accent ?? ACCENTS[0];
  const [accent, setAccent] = useState(user.accent ?? themeAccent);
  const [busy, setBusy] = useState(false);

  async function saveAccent(value: string) {
    setAccent(value);
    applyAccent(value);
    setBusy(true);
    try {
      await api.updateMe({ accent: value });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the colour.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <PlanCard />
      <AccountSecurity />
      <RecoveryCodesPanel />

      <div>
        <p className="mb-2 flex items-baseline justify-between text-[0.7rem] font-semibold uppercase tracking-[0.14em] text-slate-400">
          Accent colour
          <span className="normal-case tracking-normal text-slate-500">buttons and highlights</span>
        </p>
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
          {ACCENTS.map((value) => (
            <button
              key={value}
              type="button"
              disabled={busy}
              onClick={() => void saveAccent(value)}
              className={`aspect-square w-full rounded-lg transition ${
                accent === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
              }`}
              style={{ background: value }}
              aria-label={`Accent ${value}`}
            />
          ))}
        </div>
        {!user.accent ? (
          <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
            The theme sets this colour until you pick one. Your pick stays when you change theme.
          </p>
        ) : null}
      </div>

      <VoiceControls />
      <MicTest />
      <LimitsCard />
      <UpdateCard />
      <YourDataCard />
    </div>
  );
}

/** A copy of the account, and the one button that removes it. */
export function YourDataCard() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (busy) return;
    setBusy(true);
    try {
      await api.deleteAccount(password, word);
      localStorage.clear();
      sessionStorage.clear();
      window.location.assign('/app');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete the account.', 'error');
      setBusy(false);
    }
  }

  return (
    <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Your data</p>
      <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
        Download a copy of your profile, messages and pictures, or delete the account.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={() => window.open('/api/account/export', '_blank', 'noopener')}
        >
          Download a copy
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen((value) => !value)}>
          {open ? 'Keep my account' : 'Delete account'}
        </Button>
      </div>

      {open ? (
        <div className="mt-3 space-y-2 rounded-lg border border-red-400/30 bg-red-500/5 p-3">
          <p className="text-xs leading-relaxed text-slate-400">
            Your messages, pictures and memberships go with the account. A server you own
            must be deleted or handed over first. This cannot be undone.
          </p>
          <Field label="Password">
            <input
              className={inputClass}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              maxLength={200}
            />
          </Field>
          <Field label="Type DELETE to confirm">
            <input
              className={inputClass}
              value={word}
              onChange={(event) => setWord(event.target.value)}
              autoComplete="off"
              maxLength={6}
            />
          </Field>
          <div className="flex justify-end">
            <Button
              type="button"
              disabled={busy || !password || word !== 'DELETE'}
              onClick={() => void remove()}
            >
              {busy ? 'Deleting…' : 'Delete my account'}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
