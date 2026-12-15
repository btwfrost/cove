import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, KeyRound, Mail, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { Button, Field, Logo, inputClass } from './ui';

type Method = 'email' | 'code';

/** Public password reset: an email code, or a saved account recovery code. */
export function ResetPage() {
  const [method, setMethod] = useState<Method>('email');
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [stage, setStage] = useState<'ask' | 'reset' | 'done'>('ask');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [twoFactorRequired, setTwoFactorRequired] = useState(false);

  useEffect(() => {
    document.title = 'Reset password — Cove';
    window.scrollTo(0, 0);
    try {
      const params = new URLSearchParams(window.location.search);
      const wanted = params.get('identifier') ?? '';
      if (wanted) setIdentifier(wanted);
      if (params.get('method') === 'recovery') setMethod('code');
    } catch {
      /* a broken query string is not a reason to fail */
    }
  }, []);

  function chooseMethod(next: Method) {
    if (busy || next === method) return;
    setMethod(next);
    setStage('ask');
    setCode('');
    setPassword('');
    setConfirm('');
    setNotice('');
    setError('');
  }

  async function sendCode(event: FormEvent) {
    event.preventDefault();
    if (busy || !identifier.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api.forgotPassword(identifier.trim());
      setNotice(result.message || 'If that account has a verified email, a code is on its way.');
      setStage('reset');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the code.');
    }
    setBusy(false);
  }

  function checkPasswords(): boolean {
    if (password.length < 8) {
      setError('Use at least 8 characters for the new password.');
      return false;
    }
    if (password !== confirm) {
      setError('The two passwords do not match.');
      return false;
    }
    return true;
  }

  async function reset(event: FormEvent) {
    event.preventDefault();
    if (busy || !checkPasswords()) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.resetPassword({
        identifier: identifier.trim(),
        code: code.trim(),
        password,
      });
      setNotice(result.message || 'Your password is changed.');
      setStage('done');
      setCode('');
      setPassword('');
      setConfirm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That code did not work.');
    }
    setBusy(false);
  }

  async function recover(event: FormEvent) {
    event.preventDefault();
    if (busy || !identifier.trim() || !code.trim() || !checkPasswords()) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.recoveryReset({
        identifier: identifier.trim(),
        code: code.trim(),
        password,
      });
      setNotice(result.message || 'Your password is changed.');
      setTwoFactorRequired(Boolean(result.twoFactorRequired));
      setStage('done');
      setCode('');
      setPassword('');
      setConfirm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That username or recovery code did not work.');
    }
    setBusy(false);
  }

  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-10 sm:px-8">
      <div className="mx-auto w-full max-w-md">
        <div className="flex items-center justify-between gap-4">
          <a href="/app" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to sign in
          </a>
          <Logo size={30} />
        </div>

        <div className="mt-8 rounded-lg border border-ink-700 bg-ink-850/80 p-5 shadow-panel sm:p-7">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-tide-500/10 text-tide-300">
            {stage === 'done' ? <KeyRound size={21} /> : method === 'code' ? <ShieldCheck size={21} /> : <Mail size={21} />}
          </span>
          <h1 className="mt-4 font-display text-2xl font-semibold tracking-tight text-white">
            {stage === 'done' ? 'Password changed' : 'Forgot your password?'}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-400">
            {stage === 'done'
              ? twoFactorRequired
                ? 'Sign in with the new password, then enter your authenticator code. Two-factor stayed on.'
                : 'Sign in with your username or email and the new password. Every old session was signed out.'
              : method === 'code'
                ? 'Enter your username or email, one saved recovery code, and a new password. Each code works once.'
                : 'Enter your username or the email on your account. If the account has a verified email, Cove sends a 6-digit reset code.'}
          </p>

          {stage !== 'done' ? (
            <div
              role="tablist"
              aria-label="Reset method"
              className="mt-5 grid grid-cols-2 gap-1 rounded-[4px] border border-ink-700 bg-ink-900 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={method === 'email'}
                onClick={() => chooseMethod('email')}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition ${
                  method === 'email' ? 'bg-ink-700 text-white' : 'text-slate-500 hover:text-slate-200'
                }`}
              >
                Email code
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={method === 'code'}
                onClick={() => chooseMethod('code')}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition ${
                  method === 'code' ? 'bg-ink-700 text-white' : 'text-slate-500 hover:text-slate-200'
                }`}
              >
                Recovery code
              </button>
            </div>
          ) : null}

          {method === 'email' && stage === 'ask' ? (
            <form onSubmit={sendCode} className="mt-5 space-y-4">
              <Field label="Username or email">
                <input
                  className={inputClass}
                  value={identifier}
                  onChange={(event) => setIdentifier(event.target.value)}
                  autoComplete="username"
                  placeholder="tidewalker or you@example.com"
                  maxLength={254}
                  required
                  autoFocus
                />
              </Field>
              {error ? <ErrorLine text={error} /> : null}
              <Button type="submit" className="w-full" disabled={busy || !identifier.trim()}>
                {busy ? 'Sending…' : 'Send reset code'}
              </Button>
              <p className="text-center text-xs leading-relaxed text-slate-500">
                If you saved account recovery codes, choose the{' '}
                <button
                  type="button"
                  onClick={() => chooseMethod('code')}
                  className="text-slate-300 underline decoration-slate-600 underline-offset-2 hover:text-white"
                >
                  Recovery code
                </button>{' '}
                tab.
              </p>
            </form>
          ) : null}

          {method === 'email' && stage === 'reset' ? (
            <form onSubmit={reset} className="mt-5 space-y-4">
              {notice ? (
                <p className="rounded-lg border border-tide-500/30 bg-tide-500/10 px-3 py-2 text-xs leading-relaxed text-tide-200">
                  {notice}
                </p>
              ) : null}
              <Field label="Reset code" hint="6 digits">
                <input
                  className={`${inputClass} tracking-[0.3em]`}
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  maxLength={6}
                  required
                  autoFocus
                />
              </Field>
              <PasswordFields
                password={password}
                confirm={confirm}
                setPassword={setPassword}
                setConfirm={setConfirm}
              />
              {error ? <ErrorLine text={error} /> : null}
              <Button type="submit" className="w-full" disabled={busy || code.length !== 6 || password.length < 8 || !confirm}>
                {busy ? 'Changing…' : 'Change password'}
              </Button>
              <button
                type="button"
                onClick={() => {
                  setStage('ask');
                  setCode('');
                  setPassword('');
                  setConfirm('');
                  setError('');
                }}
                className="w-full text-center text-xs text-slate-500 transition hover:text-slate-300"
              >
                Use another account or send a new code
              </button>
            </form>
          ) : null}

          {method === 'code' && stage !== 'done' ? (
            <form onSubmit={recover} className="mt-5 space-y-4">
              <Field label="Username or email">
                <input
                  className={inputClass}
                  value={identifier}
                  onChange={(event) => setIdentifier(event.target.value)}
                  autoComplete="username"
                  placeholder="tidewalker or you@example.com"
                  maxLength={254}
                  required
                  autoFocus
                />
              </Field>
              <Field label="Recovery code" hint="10 letters and digits, one use">
                <input
                  className={`${inputClass} font-mono uppercase tracking-wider`}
                  value={code}
                  onChange={(event) => setCode(event.target.value.toUpperCase())}
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="ABCDE-FGHJK"
                  maxLength={64}
                  required
                />
              </Field>
              <PasswordFields
                password={password}
                confirm={confirm}
                setPassword={setPassword}
                setConfirm={setConfirm}
              />
              {error ? <ErrorLine text={error} /> : null}
              <Button
                type="submit"
                className="w-full"
                disabled={
                  busy ||
                  !identifier.trim() ||
                  code.trim().length < 10 ||
                  password.length < 8 ||
                  !confirm
                }
              >
                {busy ? 'Changing…' : 'Use recovery code'}
              </Button>
              <p className="text-center text-xs leading-relaxed text-slate-500">
                You make codes in{' '}
                <a href="/settings/account" className="text-slate-300 hover:text-white">
                  Account settings
                </a>
                . If two-factor is on, you still need your authenticator or a two-factor recovery code to
                sign in.
              </p>
            </form>
          ) : null}

          {stage === 'done' ? (
            <div className="mt-5">
              {notice ? (
                <p className="mb-3 rounded-lg border border-tide-500/30 bg-tide-500/10 px-3 py-2 text-xs leading-relaxed text-tide-200">
                  {notice}
                </p>
              ) : null}
              <a
                href="/app"
                className="block w-full rounded-[4px] px-4 py-2.5 text-center text-sm font-semibold text-white"
                style={{ background: 'var(--accent)' }}
              >
                Go to sign in
              </a>
            </div>
          ) : null}

          <p className="mt-5 text-xs leading-relaxed text-slate-600">
            This is a service message about your account. Read the{' '}
            <a href="/privacy" className="text-slate-400 hover:text-slate-200">
              privacy notice
            </a>{' '}
            and{' '}
            <a href="/terms" className="text-slate-400 hover:text-slate-200">
              terms
            </a>
            .
          </p>
        </div>
      </div>
    </div>
  );
}

function PasswordFields({
  password,
  confirm,
  setPassword,
  setConfirm,
}: {
  password: string;
  confirm: string;
  setPassword: (value: string) => void;
  setConfirm: (value: string) => void;
}) {
  return (
    <>
      <Field label="New password" hint="8 characters or more">
        <input
          className={inputClass}
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="new-password"
          minLength={8}
          maxLength={200}
          required
        />
      </Field>
      <Field label="Type it again">
        <input
          className={inputClass}
          type="password"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          autoComplete="new-password"
          minLength={8}
          maxLength={200}
          required
        />
      </Field>
    </>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
      {text}
    </p>
  );
}
