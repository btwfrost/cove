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
    <div data-auth-screen className="relative flex min-h-[100dvh] w-full items-center justify-center overflow-x-hidden overflow-y-auto bg-[#05080e] px-4 py-8 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
      <div aria-hidden="true" className="auth-backdrop pointer-events-none fixed inset-0 overflow-hidden" />

      <div className="auth-wrap relative z-10 grid w-full max-w-[1080px] items-center gap-10 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,460px)]">
        <div aria-hidden="true" className="auth-hero hidden select-none lg:block">
          <div className="flex items-center gap-3">
            <Logo size={46} />
            <span className="font-display text-[26px] font-bold uppercase tracking-[0.3em] text-white">
              Cove
            </span>
            <span className="ml-1 rounded-[2px] border border-cyan-300/30 bg-cyan-300/10 px-2 py-0.5 font-display text-[9px] font-semibold uppercase tracking-[0.2em] text-cyan-200">
              Net // Live
            </span>
          </div>
          <p className="auth-kicker">Squad comms · zero drag</p>
          <p className="auth-title">
            Squad up.
            <br />
            <span>Drop in.</span>
          </p>
          <p className="mt-6 max-w-[30rem] text-[15px] leading-relaxed text-slate-300">
            Crystal-clear voice, fast chat and shared screens in one sharp command deck. Free
            to start, built to stay out of your way.
          </p>
          <div className="mt-9 grid max-w-[34rem] grid-cols-3 gap-3">
            <div className="auth-spec">
              <i>01 // Voice</i>
              <b>LOW-LATENCY</b>
              <span>Peer rooms with clear, direct audio.</span>
            </div>
            <div className="auth-spec">
              <i>02 // Chat</i>
              <b>FAST + SHARP</b>
              <span>Threads, files and roles that keep up.</span>
            </div>
            <div className="auth-spec">
              <i>03 // Share</i>
              <b>SCREEN + CAM</b>
              <span>Show the round, share the screen.</span>
            </div>
          </div>
          <div className="mt-9 flex items-center gap-3 font-display text-[10px] font-semibold uppercase tracking-[0.26em] text-slate-400">
            <span className="h-1.5 w-1.5 rotate-45 bg-emerald-400 shadow-[0_0_10px_rgba(56,245,164,0.8)]" />
            <span className="text-emerald-300">System online</span>
            <span className="h-px w-16 bg-gradient-to-r from-emerald-400/60 to-transparent" />
            <span className="text-cyan-300/80">Secure channel</span>
          </div>
        </div>

        <div className="w-full max-w-[480px] justify-self-center lg:justify-self-end">
          <div className="mb-5 flex items-center justify-center gap-2.5 lg:hidden">
            <Logo size={38} />
            <span className="font-display text-2xl font-bold tracking-tight text-white">Cove</span>
          </div>

          <div className="auth-card rounded-md bg-ink-800 p-6 shadow-[0_8px_32px_rgba(0,0,0,0.45)] sm:p-8">
            <div className="auth-card-top">
              <span className="flex items-center gap-2 text-amber-300">
                <span className="h-1.5 w-1.5 rotate-45 bg-amber-400 shadow-[0_0_8px_rgba(255,176,32,0.8)]" />
                COVE // ACCESS
              </span>
              <span className="text-cyan-300/80">
                {registering ? 'NEW OPERATOR' : 'RETURNING OPERATOR'}
              </span>
            </div>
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
    </div>
  );
}
