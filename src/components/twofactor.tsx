import { useState } from 'react';
import { Check, Copy, KeyRound, ShieldCheck, ShieldOff } from 'lucide-react';
import { api } from '../lib/api';
import { store, toast, useApp } from '../lib/store';
import { Button, Field, inputClass } from './ui';

type Setup = {
  secret: string;
  otpauthUrl: string;
  recoveryCodes: string[];
};

/**
 * Inline two-factor panel for the account settings modal.
 * Three steps: confirm the password, scan the secret, type a code.
 */
export function TwoFactorPanel() {
  const user = useApp((state) => state.user);
  const enabled = Boolean(user?.twoFactorEnabled);

  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<Setup | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  function reset() {
    setOpen(false);
    setPassword('');
    setCode('');
    setSetup(null);
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      toast('Copy failed. Select the text and copy it.', 'error');
    }
  }

  async function begin(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    try {
      const data = await api.twoFactorSetup(password);
      setSetup(data);
      setPassword('');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not start setup.', 'error');
    }
    setBusy(false);
  }

  async function enable(event: React.FormEvent) {
    event.preventDefault();
    if (busy || code.trim().length < 6) return;
    setBusy(true);
    try {
      await api.twoFactorEnable(code.trim());
      store.set((state) => ({
        user: state.user ? { ...state.user, twoFactorEnabled: true } : state.user,
      }));
      toast('Two-factor is on. Keep your recovery codes safe.', 'success');
      reset();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That code did not work.', 'error');
    }
    setBusy(false);
  }

  async function disable(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !password || !code) return;
    setBusy(true);
    try {
      await api.twoFactorDisable({ password, code: code.trim() });
      store.set((state) => ({
        user: state.user ? { ...state.user, twoFactorEnabled: false } : state.user,
      }));
      toast('Two-factor is off.', 'info');
      reset();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not turn it off.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex items-start gap-3">
        <span
          className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
            enabled ? 'bg-tide-500/15 text-tide-300' : 'bg-ink-750 text-slate-400'
          }`}
        >
          {enabled ? <ShieldCheck size={16} /> : <ShieldOff size={16} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-slate-100">Two-factor authentication</p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            {enabled
              ? 'On. Your sign-in asks for a 6-digit code from your app.'
              : 'Add a second step at sign-in with any authenticator app.'}
          </p>
        </div>
        <Button
          type="button"
          variant={enabled ? 'subtle' : 'primary'}
          className="shrink-0 px-3 py-1.5 text-xs"
          onClick={() => (open ? reset() : setOpen(true))}
        >
          {open ? 'Close' : enabled ? 'Turn off' : 'Set up'}
        </Button>
      </div>

      {open && !setup ? (
        <form onSubmit={enabled ? disable : begin} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
          <Field label="Your password">
            <input
              className={inputClass}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              placeholder="••••••••"
              required
              minLength={1}
            />
          </Field>

          {enabled ? (
            <Field label="6-digit code or recovery code">
              <input
                className={inputClass}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                inputMode="text"
                autoComplete="one-time-code"
                placeholder="123456"
                maxLength={11}
                required
              />
            </Field>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={reset}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !password || (enabled && !code)}>
              {busy ? 'Checking…' : enabled ? 'Turn off' : 'Continue'}
            </Button>
          </div>
        </form>
      ) : null}

      {open && setup ? (
        <form onSubmit={enable} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
          <div className="rounded-xl border border-ink-700 bg-ink-850 p-3">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
              <KeyRound size={12} /> 1. Add this secret to your app
            </p>
            <div className="mt-2 flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-lg bg-ink-900 px-2 py-1.5 font-mono text-xs text-tide-200">
                {setup.secret}
              </code>
              <Button
                type="button"
                variant="subtle"
                className="shrink-0 px-2 py-1.5"
                onClick={() => void copy(setup.secret, 'secret')}
                title="Copy the secret"
              >
                {copied === 'secret' ? <Check size={14} /> : <Copy size={14} />}
              </Button>
            </div>
            <p className="mt-2 break-all text-[10px] leading-relaxed text-slate-600">
              {setup.otpauthUrl}
            </p>
          </div>

          <div className="rounded-xl border border-ink-700 bg-ink-850 p-3">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
              2. Save these recovery codes
            </p>
            <div className="mt-2 grid grid-cols-2 gap-1 font-mono text-xs text-slate-300">
              {setup.recoveryCodes.map((recovery) => (
                <span key={recovery}>{recovery}</span>
              ))}
            </div>
            <Button
              type="button"
              variant="subtle"
              className="mt-2 w-full px-2 py-1.5 text-xs"
              onClick={() => void copy(setup.recoveryCodes.join('\n'), 'codes')}
            >
              {copied === 'codes' ? <Check size={14} /> : <Copy size={14} />} Copy all
            </Button>
          </div>

          <Field label="3. Type the 6-digit code from the app">
            <input
              className={inputClass}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              maxLength={6}
              required
            />
          </Field>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={reset}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || code.trim().length < 6}>
              {busy ? 'Turning on…' : 'Turn on two-factor'}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
