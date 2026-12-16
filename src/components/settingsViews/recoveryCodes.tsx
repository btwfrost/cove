import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, Copy, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { toast, useApp } from '../../lib/store';
import { Button, Field, inputClass } from '../ui';

export function RecoveryCodesPanel() {
  const user = useApp((state) => state.user)!;
  const [count, setCount] = useState<number | null>(null);
  const [createdAt, setCreatedAt] = useState<number | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    void api
      .recoveryCodeStatus()
      .then((status) => {
        if (!alive) return;
        setCount(status.count);
        setCreatedAt(status.createdAt);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setCopied(false);
    try {
      const result = await api.createRecoveryCodes({
        password,
        ...(user.twoFactorEnabled ? { code: code.trim() } : {}),
      });
      setCodes(result.codes);
      setCount(result.codes.length);
      setCreatedAt(result.createdAt);
      setPassword('');
      setCode('');
      toast('New recovery codes made. Save them now; they are shown once.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make recovery codes.', 'error');
    }
    setBusy(false);
  }

  async function copyCodes() {
    if (!codes) return;
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
      toast('Recovery codes copied.', 'success');
    } catch {
      toast('Could not copy. Select the codes and copy them by hand.', 'error');
    }
  }

  return (
    <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
      <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
        <ShieldCheck size={16} className="text-tide-300" /> Account recovery codes
      </p>
      <p className="mt-1 text-xs leading-relaxed text-slate-500">
        Use one of these if you forget your password and cannot get an email. Each code works once.
        These are separate from the recovery codes for two-factor sign-in.
      </p>
      <p className="mt-2 text-xs text-slate-400">
        {count === null
          ? 'Checking…'
          : count > 0
            ? `${count} unused ${count === 1 ? 'code' : 'codes'} saved${createdAt ? ` since ${new Date(createdAt).toLocaleDateString()}` : ''}.`
            : 'No recovery codes saved yet.'}
      </p>

      {count === 0 ? (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2.5">
          <ShieldAlert size={15} className="mt-0.5 shrink-0 text-amber-300" />
          <div>
            <p className="text-xs font-medium text-amber-100">You have no recovery codes</p>
            <p className="mt-0.5 text-xs leading-relaxed text-amber-200/80">
              If you forget your password and cannot get email, you could lose access. Make a set now
              and keep it somewhere safe.
            </p>
            <button
              type="button"
              onClick={() => passwordRef.current?.focus()}
              className="mt-1.5 text-xs font-semibold text-amber-200 underline decoration-amber-400/40 underline-offset-2 hover:text-amber-100"
            >
              Make codes now
            </button>
          </div>
        </div>
      ) : null}

      {codes ? (
        <div className="mt-3 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3">
          <p className="text-xs font-medium text-amber-200">
            Save these now. They will not be shown again. Making a new set replaces them all.
          </p>
          <ol className="mt-2 grid grid-cols-1 gap-1 font-mono text-sm text-amber-100 sm:grid-cols-2">
            {codes.map((item) => (
              <li key={item} className="rounded-md bg-ink-900/40 px-2 py-1 tracking-wider">
                {item}
              </li>
            ))}
          </ol>
          <Button type="button" variant="ghost" className="mt-2" onClick={() => void copyCodes()}>
            {copied ? <CheckCircle2 size={14} /> : <Copy size={14} />}
            {copied ? 'Copied' : 'Copy all codes'}
          </Button>
        </div>
      ) : null}

      <form onSubmit={create} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
        <Field label="Current password" hint="proves this is really you">
          <input
            ref={passwordRef}
            className={inputClass}
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            maxLength={200}
            required
          />
        </Field>
        {user.twoFactorEnabled ? (
          <Field label="Authenticator code" hint="6 digits, or a recovery code">
            <input
              className={inputClass}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="one-time-code"
              maxLength={32}
              required
            />
          </Field>
        ) : null}
        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={busy || !password || (Boolean(user.twoFactorEnabled) && !code.trim())}
          >
            {busy ? 'Making…' : count && count > 0 ? 'Replace codes' : 'Create codes'}
          </Button>
        </div>
      </form>
    </section>
  );
}
