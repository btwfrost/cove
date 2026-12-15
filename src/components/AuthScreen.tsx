import { useCallback, useState } from 'react';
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

  const registering = mode === 'register';

  return (
    <div className="relative flex min-h-[100dvh] w-full items-center justify-center overflow-x-hidden overflow-y-auto bg-[#101116] px-4 py-8 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
      {/* A soft, blurred colour field behind the card, like a blurple backdrop photo. */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden bg-[#0f1017]">
        <div className="absolute -left-32 -top-40 h-[70vmax] w-[70vmax] rounded-full bg-[#5865f2]/70 blur-[130px]" />
        <div className="absolute -bottom-48 -right-32 h-[65vmax] w-[65vmax] rounded-full bg-[#7c3aed]/60 blur-[140px]" />
        <div className="absolute left-1/2 top-1/4 h-[42vmax] w-[42vmax] -translate-x-1/2 rounded-full bg-[#1d9bd1]/40 blur-[120px]" />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,rgba(8,9,13,0.62)_100%)]" />
      </div>

      <div className="relative z-10 w-full max-w-[480px]">
        <div className="mb-5 flex items-center justify-center gap-2.5">
          <Logo size={36} />
          <span className="text-2xl font-bold tracking-tight text-white">Cove</span>
        </div>

        <div className="rounded-md bg-ink-800 p-6 shadow-[0_8px_32px_rgba(0,0,0,0.45)] sm:p-8">
          {challenge ? (
            <form onSubmit={submitCode} className="space-y-5">
              <div className="text-center">
                <h1 className="text-2xl font-bold leading-8 text-white">Two-factor sign in</h1>
                <p className="mt-1 text-[15px] leading-5 text-ink-400">
                  Open your authenticator app and type the 6-digit code. A recovery code works
                  too.
                </p>
              </div>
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
                <p className="rounded-[3px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                  {error}
                </p>
              ) : null}

              <Button type="submit" className="w-full" disabled={busy || code.trim().length < 6}>
                {busy ? 'Checking…' : 'Log In'}
              </Button>

              <button
                type="button"
                onClick={() => {
                  setChallenge(null);
                  setCode('');
                  setError(null);
                  resetBotCheck();
                }}
                className="w-full text-center text-[13px] font-medium text-tide-300 hover:underline"
              >
                Use a different account
              </button>
            </form>
          ) : verify ? (
            <form onSubmit={submitVerify} className="space-y-5">
              <div className="text-center">
                <h1 className="text-2xl font-bold leading-8 text-white">Check your email</h1>
                <p className="mt-1 text-[15px] leading-5 text-ink-400">
                  Type the 6-digit code sent to{' '}
                  <span className="text-[#dbdee1]">{verify.email || 'your email'}</span>. If it
                  expired, send a new one.
                </p>
              </div>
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
                <p className="rounded-[3px] border border-tide-500/40 bg-tide-500/15 px-3 py-2 text-sm text-tide-100">
                  {notice}
                </p>
              ) : null}
              {error ? (
                <p className="rounded-[3px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                  {error}
                </p>
              ) : null}

              <Button type="submit" className="w-full" disabled={busy || code.trim().length < 6}>
                {busy ? 'Checking…' : 'Verify and continue'}
              </Button>

              <div className="flex items-center justify-between text-[13px]">
                <button
                  type="button"
                  onClick={() => void resend()}
                  disabled={busy}
                  className="text-ink-400 transition hover:text-white disabled:opacity-50"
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
                  className="text-ink-400 transition hover:text-white"
                >
                  Use another account
                </button>
              </div>
            </form>
          ) : (
            <>
              <div className="mb-5 text-center">
                <h1 className="text-2xl font-bold leading-8 text-white">
                  {registering ? 'Create an account' : 'Welcome back!'}
                </h1>
                <p className="mt-1 text-[15px] leading-5 text-ink-400">
                  {registering
                    ? 'We are glad to see you! Enter your details to make your account.'
                    : 'We are so excited to see you again!'}
                </p>
              </div>

              <form onSubmit={submit} className="space-y-5">
                <Field
                  label={registering ? 'Username' : 'Username or email'}
                  hint={registering ? 'letters, numbers, . or _' : undefined}
                >
                  <input
                    className={inputClass}
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    autoComplete="username"
                    placeholder={registering ? 'tidewalker' : 'tidewalker or you@example.com'}
                    required
                    minLength={3}
                    maxLength={registering ? 20 : 254}
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </Field>

                {registering ? (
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

                {registering && emailSignup ? (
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

                <Field label="Password" hint={registering ? '8 characters or more' : undefined}>
                  <input
                    className={inputClass}
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete={registering ? 'new-password' : 'current-password'}
                    placeholder="••••••••"
                    required
                    minLength={registering ? 8 : 1}
                  />
                </Field>

                {!registering ? (
                  <p className="-mt-2 text-right text-[13px]">
                    <a
                      href={`/reset${username.trim() ? `?identifier=${encodeURIComponent(username.trim())}` : ''}`}
                      className="font-medium text-tide-300 hover:underline"
                    >
                      Forgot your password?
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
                    <p className="mt-1 text-center text-[10px] text-ink-500">
                      Protected by Cloudflare Turnstile
                    </p>
                  </div>
                ) : null}

                {error ? (
                  <p className="rounded-[3px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                    {error}
                  </p>
                ) : null}

                <Button
                  type="submit"
                  className="w-full py-2.5 font-medium"
                  disabled={
                    busy ||
                    !botChecked ||
                    (registering && emailSignup && !email.trim())
                  }
                >
                  {busy
                    ? 'One moment…'
                    : !botChecked
                      ? 'Finish the bot check'
                      : registering
                        ? 'Create my account'
                        : 'Sign in'}
                </Button>
              </form>

              <p className="mt-4 text-[14px] text-ink-400">
                {registering ? 'Already have an account?' : 'Need an account?'}{' '}
                <button
                  type="button"
                  onClick={() => switchMode(registering ? 'login' : 'register')}
                  className="font-medium text-tide-300 hover:underline"
                >
                  {registering ? 'Sign in' : 'Register'}
                </button>
              </p>
            </>
          )}
        </div>

        <p className="mt-5 text-center text-xs leading-relaxed text-white/60">
          By continuing you agree to the{' '}
          <a href="/terms" className="text-white/80 underline-offset-2 hover:underline">
            terms
          </a>{' '}
          and the{' '}
          <a href="/rules" className="text-white/80 underline-offset-2 hover:underline">
            rules
          </a>
          . Read the{' '}
          <a href="/privacy" className="text-white/80 underline-offset-2 hover:underline">
            privacy notice
          </a>
          .
        </p>
        <p className="mt-2 text-center text-[11px] text-white/40">
          New accounts start with their own server, #welcome and #general channels, and a voice
          lounge. <a href="/about" className="underline-offset-2 hover:underline">About Cove</a> ·{' '}
          <a href="/faq" className="underline-offset-2 hover:underline">Questions</a>
        </p>
      </div>
    </div>
  );
}
