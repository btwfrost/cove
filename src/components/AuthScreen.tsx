import { useCallback, useState } from 'react';
import { ShieldCheck, Gauge, Waves, Users } from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { Button, Field, Logo, inputClass } from './ui';
import { Turnstile } from './Turnstile';

type Mode = 'login' | 'register';

/** A landing-page CTA can open the account form directly. */
function initialMode(): Mode {
  if (typeof window === 'undefined') return 'login';
  return new URLSearchParams(window.location.search).get('mode') === 'register'
    ? 'register'
    : 'login';
}

export function AuthScreen({ onDone }: { onDone: () => void }) {
  const siteKey = useApp((state) => state.turnstileSiteKey);
  const emailSignup = useApp((state) => state.emailSignup);
  const [mode, setMode] = useState<Mode>(initialMode);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [verify, setVerify] = useState<{ username: string; email: string } | null>(null);
  const [botToken, setBotToken] = useState('');
  const [botReset, setBotReset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');

  const botChecked = siteKey ? Boolean(botToken) : true;
  const onToken = useCallback((token: string) => {
    setBotToken(token);
    setError((current) => (current === 'Finish the bot check first.' ? null : current));
  }, []);
  const onExpire = useCallback(() => setBotToken(''), []);

  const resetBotCheck = useCallback(() => {
    setBotToken('');
    setBotReset((value) => value + 1);
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!botChecked) {
      setError('Finish the bot check first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (mode === 'register') {
        const result = await api.register({
          username: username.trim(),
          displayName: displayName.trim(),
          password,
          email: emailSignup ? email.trim() : undefined,
          turnstileToken: botToken || undefined,
        });
        if (result.verify && result.username) {
          setVerify({ username: result.username, email: result.email ?? email.trim() });
          setBusy(false);
          return;
        }
        onDone();
        return;
      }

      const result = await api.login({
        username: username.trim(),
        password,
        turnstileToken: botToken || undefined,
      });
      if (result.verifyEmail && result.username) {
        setVerify({ username: result.username, email: result.email ?? '' });
        setBusy(false);
        return;
      }
      if (api.needsTwoFactor(result) && result.challenge) {
        setChallenge(result.challenge);
        setBusy(false);
        return;
      }
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      resetBotCheck();
      setBusy(false);
    }
  }

  async function submitCode(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.loginTwoFactor({ challenge, code: code.trim() });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That code did not work.');
      setBusy(false);
    }
  }

  async function submitVerify(event: React.FormEvent) {
    event.preventDefault();
    if (!verify || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.verifyEmail({ username: verify.username, code: code.trim() });
      if (result.twoFactor && result.challenge) {
        setChallenge(result.challenge);
        setVerify(null);
        setBusy(false);
        return;
      }
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That code did not work.');
      setBusy(false);
    }
  }

  async function resend() {
    if (!verify || busy) return;
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      await api.resendEmailCode(verify.username);
      setNotice('A new code is on its way.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send another code.');
    } finally {
      setBusy(false);
    }
  }

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    resetBotCheck();
    setChallenge(null);
    setVerify(null);
    setNotice('');
    setCode('');
  }

  return (
    <div className="relative flex min-h-[100dvh] w-full flex-col overflow-x-hidden overflow-y-auto bg-ink-900 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] lg:flex-row">
      <div className="pointer-events-none absolute -left-40 top-[-10%] h-[520px] w-[520px] rounded-full bg-tide-500/10 blur-[120px]" />
      <div className="pointer-events-none absolute bottom-[-20%] right-[-10%] h-[480px] w-[480px] rounded-full bg-indigo-500/10 blur-[120px]" />

      <section className="relative z-10 hidden flex-1 flex-col justify-center px-8 py-14 sm:px-14 lg:flex lg:px-16">
        <div className="flex items-center gap-3">
          <Logo size={44} />
          <span className="font-display text-2xl font-semibold tracking-tight text-white">Cove</span>
        </div>
        <h1 className="mt-10 max-w-xl font-display text-4xl font-semibold leading-[1.05] tracking-tight text-white sm:text-5xl">
          Voice that keeps up.
          <span className="block text-tide-300">Rooms that stay calm.</span>
        </h1>
        <p className="mt-5 max-w-md text-base leading-relaxed text-slate-400">
          Servers, text channels and peer-to-peer voice. Sound arrives in under a frame, not a
          second. No downloads, no boosts, no noise.
        </p>

        <ul className="mt-9 grid max-w-lg gap-3 sm:grid-cols-2">
          {[
            { icon: Gauge, title: 'Direct audio paths', body: 'Peer voice skips the middle hop.' },
            { icon: Waves, title: 'Live speaking rings', body: 'See who is talking at a glance.' },
            { icon: ShieldCheck, title: 'Private by default', body: 'Private servers, hashed keys.' },
            { icon: Users, title: 'Up to 8 in a room', body: 'Fast mesh, zero per-minute cost.' },
          ].map((item) => (
            <li
              key={item.title}
              className="flex items-start gap-3 rounded-2xl border border-ink-700/80 bg-ink-850/60 p-4"
            >
              <item.icon size={18} className="mt-0.5 shrink-0 text-tide-400" />
              <div>
                <p className="text-sm font-semibold text-slate-100">{item.title}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-500">{item.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="relative z-10 flex w-full flex-1 items-start justify-start border-ink-700/70 bg-ink-850/70 px-6 py-8 backdrop-blur sm:px-10 sm:py-12 lg:w-[460px] lg:flex-none lg:items-center lg:justify-center lg:border-l lg:px-6">
        <div className="w-full max-w-sm">
          <div className="mb-6 flex items-center gap-3 lg:hidden">
            <Logo size={36} />
            <span className="font-display text-xl font-semibold tracking-tight text-white">Cove</span>
          </div>
          <div className="mb-6 lg:hidden">
            <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
              {mode === 'login' ? 'Welcome back' : 'Make your account'}
            </h1>
            <p className="mt-1 text-sm leading-relaxed text-slate-400">
              {mode === 'login'
                ? 'Sign in to your server.'
                : 'One minute, then your own server is ready.'}
            </p>
          </div>
          <div className="mb-6 flex rounded-xl border border-ink-700 bg-ink-900/60 p-1">
            {(['login', 'register'] as Mode[]).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => switchMode(value)}
                className={`flex-1 rounded-lg px-3 py-2 text-sm font-semibold transition ${
                  mode === value
                    ? 'bg-ink-650 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {value === 'login' ? 'Sign in' : 'Create account'}
              </button>
            ))}
          </div>

          {challenge ? (
            <form onSubmit={submitCode} className="space-y-4">
              <p className="rounded-xl border border-ink-700 bg-ink-900/60 px-3 py-2 text-xs leading-relaxed text-slate-400">
                Two-factor is on for this account. Open your authenticator app and type the
                6-digit code. A recovery code works too.
              </p>
              <Field label="Authentication code">
                <input
                  className={`${inputClass} tracking-[0.3em]`}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  inputMode="text"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  maxLength={11}
                  autoFocus
                  required
                />
              </Field>

              {error ? (
                <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                  {error}
                </p>
              ) : null}

              <Button type="submit" className="w-full" disabled={busy || code.trim().length < 6}>
                {busy ? 'Checking…' : 'Continue'}
              </Button>

              <button
                type="button"
                onClick={() => {
                  setChallenge(null);
                  setCode('');
                  setError(null);
                  resetBotCheck();
                }}
                className="w-full text-center text-xs text-slate-500 transition hover:text-slate-300"
              >
                Use a different account
              </button>
            </form>
          ) : verify ? (
            <form onSubmit={submitVerify} className="space-y-4">
              <p className="rounded-xl border border-ink-700 bg-ink-900/60 px-3 py-2 text-xs leading-relaxed text-slate-400">
                Type the 6-digit code sent to{' '}
                <span className="text-slate-200">{verify.email || 'your email'}</span>. If it
                expired, send a new one.
              </p>
              <Field label="Email code">
                <input
                  className={`${inputClass} tracking-[0.3em]`}
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  maxLength={6}
                  autoFocus
                  required
                />
              </Field>

              {notice ? (
                <p className="rounded-xl border border-tide-500/30 bg-tide-500/10 px-3 py-2 text-sm text-tide-200">
                  {notice}
                </p>
              ) : null}
              {error ? (
                <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                  {error}
                </p>
              ) : null}

              <Button type="submit" className="w-full" disabled={busy || code.trim().length < 6}>
                {busy ? 'Checking…' : 'Verify and continue'}
              </Button>

              <div className="flex items-center justify-between text-xs">
                <button
                  type="button"
                  onClick={() => void resend()}
                  disabled={busy}
                  className="text-slate-400 transition hover:text-slate-200 disabled:opacity-50"
                >
                  Send a new code
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setVerify(null);
                    setCode('');
                    setError(null);
                    resetBotCheck();
                  }}
                  className="text-slate-500 transition hover:text-slate-300"
                >
                  Use another account
                </button>
              </div>
            </form>
          ) : (
          <form onSubmit={submit} className="space-y-4">
            <Field label={mode === 'login' ? 'Username or email' : 'Username'} hint={mode === 'register' ? 'letters, numbers, . or _' : undefined}>
              <input
                className={inputClass}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                autoComplete="username"
                                  placeholder={mode === 'login' ? 'tidewalker or you@example.com' : 'tidewalker'}
                  required
                  minLength={3}
                  maxLength={mode === 'login' ? 254 : 20}
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>

            {mode === 'register' ? (
              <Field label="Display name" hint="optional">
                <input
                  className={inputClass}
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder="Tide Walker"
                  maxLength={32}
                />
              </Field>
            ) : null}

            {mode === 'register' && emailSignup ? (
              <Field label="Email" hint="we send a 6-digit code">
                <input
                  className={inputClass}
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoComplete="email"
                  placeholder="you@example.com"
                  required
                  maxLength={254}
                />
              </Field>
            ) : null}

            <Field label="Password" hint={mode === 'register' ? '8 characters or more' : undefined}>
              <input
                className={inputClass}
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                placeholder="••••••••"
                required
                minLength={mode === 'register' ? 8 : 1}
              />
            </Field>

            {mode === 'login' ? (
              <p className="-mt-2 text-right text-xs">
                <a
                  href={`/reset${username.trim() ? `?identifier=${encodeURIComponent(username.trim())}` : ''}`}
                  className="text-slate-400 transition hover:text-slate-200"
                >
                  Forgot password?
                </a>
              </p>
            ) : null}

            {siteKey ? (
              <div>
                <Turnstile
                  key={botReset}
                  siteKey={siteKey}
                  onToken={onToken}
                  onExpire={onExpire}
                />
                <p className="mt-1 text-center text-[10px] text-slate-600">
                  Protected by Cloudflare Turnstile
                </p>
              </div>
            ) : null}

            {error ? (
              <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                {error}
              </p>
            ) : null}

            <Button
              type="submit"
              className="w-full"
              disabled={
                busy ||
                !botChecked ||
                (mode === 'register' && emailSignup && !email.trim())
              }
            >
              {busy
                ? 'One moment…'
                : !botChecked
                  ? 'Finish the bot check'
                  : mode === 'login'
                    ? 'Sign in'
                    : 'Create my account'}
            </Button>
          </form>
          )}

          <p className="mt-5 text-center text-xs leading-relaxed text-slate-500">
            New accounts start with their own server,{' '}
            <span className="text-slate-400">#welcome</span> and{' '}
            <span className="text-slate-400">#general</span> channels, and a voice lounge.
          </p>

          <p className="mt-3 text-center text-[11px] leading-relaxed text-slate-600">
            By continuing you agree to the{' '}
            <a href="/terms" className="text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline">
              terms
            </a>{' '}
            and the{' '}
            <a href="/rules" className="text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline">
              rules
            </a>
            . Read the{' '}
            <a href="/privacy" className="text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline">
              privacy notice
            </a>
            . New here? Read{' '}
            <a href="/about" className="text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline">
              about Cove
            </a>{' '}
            or the{' '}
            <a href="/faq" className="text-slate-400 underline-offset-2 hover:text-slate-200 hover:underline">
              questions and answers
            </a>
            .
          </p>
        </div>
      </section>
    </div>
  );
}
