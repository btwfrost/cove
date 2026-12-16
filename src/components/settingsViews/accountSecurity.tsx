import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, Mail } from 'lucide-react';
import { api } from '../../lib/api';
import { store, toast, useApp } from '../../lib/store';
import type { User } from '../../lib/types';
import { Button, Field, inputClass } from '../ui';

export function AccountSecurity() {
  const user = useApp((state) => state.user)!;
  const [currentEmail, setCurrentEmail] = useState<string | null>(user.email ?? null);
  const [emailVerified, setEmailVerified] = useState(Boolean(user.emailVerified));
  const [pendingEmail, setPendingEmail] = useState<string | null>(user.pendingEmail ?? null);
  const [newEmail, setNewEmail] = useState(user.email ?? '');
  const [emailPassword, setEmailPassword] = useState('');
  const [emailTwoFactor, setEmailTwoFactor] = useState('');
  const [code, setCode] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);

  function patchUser(updated: User) {
    store.set((state) => ({
      user: state.user ? { ...state.user, ...updated } : state.user,
    }));
  }

  useEffect(() => {
    let alive = true;
    void api
      .me()
      .then(({ user: fresh }) => {
        if (!alive) return;
        patchUser(fresh);
        setCurrentEmail(fresh.email ?? null);
        setEmailVerified(Boolean(fresh.emailVerified));
        setPendingEmail(fresh.pendingEmail ?? null);
        setNewEmail(fresh.pendingEmail ?? fresh.email ?? '');
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  async function saveEmail(event: FormEvent) {
    event.preventDefault();
    if (emailBusy) return;
    setEmailBusy(true);
    setNotice('');
    try {
      const result = await api.changeEmail({
        email: newEmail.trim(),
        password: emailPassword,
        ...(user.twoFactorEnabled ? { code: emailTwoFactor.trim() } : {}),
      });
      setPendingEmail(result.pendingEmail);
      setEmailPassword('');
      setEmailTwoFactor('');
      setCode('');
      setNotice(
        result.debugCode
          ? `Test code: ${result.debugCode}`
          : `A 6-digit code is on its way to ${result.pendingEmail}.`,
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not start the email change.', 'error');
    }
    setEmailBusy(false);
  }

  async function verifyEmail(event: FormEvent) {
    event.preventDefault();
    if (emailBusy) return;
    setEmailBusy(true);
    try {
      const { user: updated } = await api.verifyEmailChange(code.trim());
      patchUser(updated);
      setCurrentEmail(updated.email ?? null);
      setEmailVerified(true);
      setPendingEmail(null);
      setCode('');
      setNotice('');
      toast('Email saved and verified.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That code did not work.', 'error');
    }
    setEmailBusy(false);
  }

  async function resend() {
    if (resendBusy) return;
    setResendBusy(true);
    try {
      const result = await api.resendEmailChange();
      setNotice(
        result.debugCode
          ? `Test code: ${result.debugCode}`
          : `A new code is on its way to ${result.pendingEmail}.`,
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send another code.', 'error');
    }
    setResendBusy(false);
  }

  async function cancelEmail() {
    if (emailBusy) return;
    setEmailBusy(true);
    try {
      await api.cancelEmailChange();
      setPendingEmail(null);
      setCode('');
      setNotice('');
      setNewEmail(currentEmail ?? '');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not cancel the change.', 'error');
    }
    setEmailBusy(false);
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (passwordBusy) return;
    if (newPassword !== confirmPassword) {
      toast('The two new passwords are different.', 'error');
      return;
    }
    setPasswordBusy(true);
    try {
      await api.changePassword({
        currentPassword,
        newPassword,
        ...(user.twoFactorEnabled ? { code: twoFactorCode.trim() } : {}),
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTwoFactorCode('');
      toast('Password changed. Other devices were signed out.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the password.', 'error');
    }
    setPasswordBusy(false);
  }

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Mail size={16} className="text-tide-300" /> Email
        </p>
        {currentEmail ? (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
            {currentEmail}
            {emailVerified ? (
              <span className="inline-flex items-center gap-1 text-tide-300">
                <CheckCircle2 size={12} /> verified
              </span>
            ) : (
              <span className="text-amber-300">not verified</span>
            )}
          </p>
        ) : (
          <p className="mt-1 text-xs text-slate-500">
            Add an email for reset codes, or make account recovery codes below.
          </p>
        )}

        {pendingEmail ? (
          <form onSubmit={verifyEmail} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
            <p className="text-xs leading-relaxed text-slate-400">
              Type the code sent to <span className="text-slate-200">{pendingEmail}</span>.
            </p>
            <Field label="6-digit code">
              <input
                className={inputClass}
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
              />
            </Field>
            {notice ? <p className="text-xs text-tide-200">{notice}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={emailBusy || code.length !== 6}>
                {emailBusy ? 'Checking…' : 'Verify email'}
              </Button>
              <Button type="button" variant="ghost" disabled={resendBusy} onClick={() => void resend()}>
                {resendBusy ? 'Sending…' : 'Send again'}
              </Button>
              <Button type="button" variant="ghost" disabled={emailBusy} onClick={() => void cancelEmail()}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={saveEmail} className="mt-3 space-y-3 border-t border-ink-700 pt-3">
            <Field label={currentEmail ? 'New email' : 'Email'}>
              <input
                className={inputClass}
                type="email"
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                autoComplete="email"
                maxLength={254}
                required
              />
            </Field>
            <Field label="Your password" hint="proves this is really you">
              <input
                className={inputClass}
                type="password"
                value={emailPassword}
                onChange={(event) => setEmailPassword(event.target.value)}
                autoComplete="current-password"
                maxLength={200}
                required
              />
            </Field>
            {user.twoFactorEnabled ? (
              <Field label="Authenticator code" hint="6 digits, or a recovery code">
                <input
                  className={inputClass}
                  value={emailTwoFactor}
                  onChange={(event) => setEmailTwoFactor(event.target.value)}
                  autoComplete="one-time-code"
                  maxLength={32}
                  required
                />
              </Field>
            ) : null}
            {notice ? <p className="text-xs text-tide-200">{notice}</p> : null}
            <div className="flex justify-end">
              <Button
                type="submit"
                disabled={
                  emailBusy ||
                  !newEmail.trim() ||
                  !emailPassword ||
                  (Boolean(user.twoFactorEnabled) && !emailTwoFactor.trim())
                }
              >
                {emailBusy ? 'Sending…' : currentEmail ? 'Change email' : 'Add email'}
              </Button>
            </div>
          </form>
        )}
      </section>

      <section className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <KeyRound size={16} className="text-tide-300" /> Password
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Changing it signs out every other device. This one stays signed in.
        </p>
        <form onSubmit={savePassword} className="mt-3 space-y-3">
          <Field label="Current password">
            <input
              className={inputClass}
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              autoComplete="current-password"
              maxLength={200}
              required
            />
          </Field>
          <Field label="New password" hint="8 to 200 characters">
            <input
              className={inputClass}
              type="password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              autoComplete="new-password"
              minLength={8}
              maxLength={200}
              required
            />
          </Field>
          <Field label="Repeat new password">
            <input
              className={inputClass}
              type="password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              autoComplete="new-password"
              minLength={8}
              maxLength={200}
              required
            />
          </Field>
          {user.twoFactorEnabled ? (
            <Field label="Authenticator code" hint="6 digits, or a recovery code">
              <input
                className={inputClass}
                value={twoFactorCode}
                onChange={(event) => setTwoFactorCode(event.target.value)}
                autoComplete="one-time-code"
                maxLength={32}
                required
              />
            </Field>
          ) : null}
          <div className="flex justify-end">
            <Button
              type="submit"
              disabled={
                passwordBusy ||
                !currentPassword ||
                newPassword.length < 8 ||
                !confirmPassword ||
                (Boolean(user.twoFactorEnabled) && !twoFactorCode.trim())
              }
            >
              {passwordBusy ? 'Saving…' : 'Change password'}
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}
