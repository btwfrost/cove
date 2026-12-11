import { useCallback, useState } from 'react';
import { ShieldCheck, Gauge, Waves, Users } from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { Button, Field, Logo, inputClass } from './ui';
import { Turnstile } from './Turnstile';

type Mode = 'login' | 'register';

export function AuthScreen({ onDone }: { onDone: () => void }) {
  const siteKey = useApp((state) => state.turnstileSiteKey);
  const [mode, setMode] = useState<Mode>('login');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [botToken, setBotToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');

  const botChecked = siteKey ? Boolean(botToken) : true;
  const onToken = useCallback((token: string) => {
    setBotToken(token);
    setError(null);
  }, []);
  const onExpire = useCallback(() => setBotToken(''), []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'register' && !botChecked) {
      setError('Finish the bot check first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (mode === 'register') {
        await api.register({
          username: username.trim(),
          displayName: displayName.trim(),
          password,
          turnstileToken: botToken || undefined,
        });
        onDone();
        return;
      }

      const result = await api.login({ username: username.trim(), password });
      if (api.needsTwoFactor(result) && result.challenge) {
        setChallenge(result.challenge);
        setBusy(false);
        return;
      }
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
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

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    setBotToken('');
    setChallenge(null);
    setCode('');
  }

  return (
    <div className="relative flex min-h-[100dvh] w-full flex-col overflow-hidden bg-ink-900 lg:flex-row">
      <div className="pointer-events-none absolute -left-40 top-[-10%] h-[520px] w-[520px] rounded-full bg-tide-500/10 blur-[120px]" />
      <div className="pointer-events-none absolute bottom-[-20%] right-[-10%] h-[480px] w-[480px] rounded-full bg-indigo-500/10 blur-[120px]" />

      <section className="relative z-10 flex flex-1 flex-col justify-center px-8 py-14 sm:px-14 lg:px-16">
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
            { icon: ShieldCheck, title: 'Private by default', body: 'Invite-only servers, hashed keys.' },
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

      <section className="relative z-10 flex w-full items-center justify-center border-t border-ink-700/70 bg-ink-850/70 px-6 py-12 backdrop-blur lg:w-[460px] lg:border-l lg:border-t-0">
        <div className="w-full max-w-sm">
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
                }}
                className="w-full text-center text-xs text-slate-500 transition hover:text-slate-300"
              >
                Use a different account
              </button>
            </form>
          ) : (
          <form onSubmit={submit} className="space-y-4">
            <Field label="Username" hint="letters, numbers, . or _">
              <input
                className={inputClass}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                autoComplete="username"
                placeholder="tidewalker"
                required
                minLength={3}
                maxLength={20}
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

            {mode === 'register' && siteKey ? (
              <div>
                <Turnstile siteKey={siteKey} onToken={onToken} onExpire={onExpire} />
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

            <Button type="submit" className="w-full" disabled={busy || !botChecked}>
              {busy
                ? 'One moment…'
                : mode === 'login'
                  ? 'Sign in'
                  : botChecked
                    ? 'Create my account'
                    : 'Finish the bot check'}
            </Button>
          </form>
          )}

          <p className="mt-5 text-center text-xs leading-relaxed text-slate-500">
            New accounts start with their own server, a <span className="text-slate-400">#general</span>{' '}
            channel and a voice lounge.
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
