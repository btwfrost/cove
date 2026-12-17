import { useEffect, useState } from 'react';
import { Laptop, LogOut, ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { askNotifyPermission, notifyEnabled, setNotifyEnabled } from '../../lib/notify';
import { toast } from '../../lib/store';
import type { AccountSession } from '../../lib/types';
import { Button } from '../ui';
import { PushToggle } from '../pushToggle';
import { SoundSettings } from '../soundSettings';
import { BlockedPeople } from '../blockedPeople';
import { TwoFactorPanel } from '../twofactor';

export function Notifications() {
  const [noticesOn, setNoticesOn] = useState(() => notifyEnabled());

  return (
    <div className="space-y-4">
      <button
        type="button"
        aria-pressed={noticesOn}
        onClick={() => {
          const next = !noticesOn;
          setNotifyEnabled(next);
          setNoticesOn(next);
          if (next) askNotifyPermission();
          toast(next ? 'Desktop notices on.' : 'Desktop notices off.', 'info');
        }}
        className="flex w-full items-center justify-between rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Desktop notices</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            A popup for a call, a mention or a new direct message while Cove is behind another window.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
            noticesOn ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
              noticesOn ? 'translate-x-[16px]' : 'translate-x-0'
            }`}
          />
        </span>
      </button>

      <PushToggle />
      <SoundSettings />
    </div>
  );
}

export function Privacy() {
  return (
    <div className="space-y-4">
      <BlockedPeople />
      <div className="flex items-start gap-3 rounded-lg border border-ink-700 bg-ink-900/50 p-3">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-tide-300" />
        <div>
          <p className="text-sm font-medium text-slate-200">How your account is kept safe</p>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed text-slate-500">
            <li>Your password is stored as a bcrypt hash. Nobody can read it back.</li>
            <li>The session cookie is HttpOnly, SameSite=Lax and Secure on https.</li>
            <li>Login is limited per IP, and two-factor stops a stolen password.</li>
            <li>Account recovery codes are hashed, work once, and are replaced as a set.</li>
          </ul>
        </div>
      </div>

      <TwoFactorPanel />

      <SignedInDevices />

      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
        <p className="text-sm font-medium text-slate-200">Sign out</p>
        <p className="mt-0.5 text-xs text-slate-500">Ends this session on this device.</p>
        <Button
          type="button"
          variant="ghost"
          className="mt-2"
          onClick={() => void api.logout().finally(() => window.location.reload())}
        >
          <LogOut size={15} /> Sign out
        </Button>
      </div>
    </div>
  );
}

export function SignedInDevices() {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [logins, setLogins] = useState<{ id: string; device: string; at: number }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  function load() {
    setError('');
    return api
      .sessions()
      .then((result) => {
        setSessions(result.sessions);
        setLogins(result.logins);
      })
      .catch((next) => {
        setError(next instanceof Error ? next.message : 'Could not load your devices.');
      });
  }

  useEffect(() => {
    void load();
  }, []);

  async function signOutOne(session: AccountSession) {
    if (busy) return;
    setBusy(session.id);
    try {
      await api.signOutSession(session.id);
      toast('Device signed out.', 'info');
      await load();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not sign out that device.', 'error');
    }
    setBusy(null);
  }

  async function signOutOthers() {
    if (busy) return;
    if (!window.confirm('Sign out every other device?')) return;
    setBusy('all');
    try {
      const result = await api.signOutOtherSessions();
      toast(
        result.signedOut > 0
          ? `Signed out ${result.signedOut} other ${result.signedOut === 1 ? 'device' : 'devices'}.`
          : 'No other devices were signed in.',
        'info',
      );
      await load();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not sign out the other devices.', 'error');
    }
    setBusy(null);
  }

  const others = (sessions ?? []).filter((session) => !session.current);

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
        <Laptop size={16} className="text-tide-300" /> Signed-in devices
      </p>
      <p className="mt-0.5 text-xs text-slate-500">
        Devices with an open Cove session. Sign out any device you do not use.
      </p>
      {sessions === null ? (
        error ? (
          <div className="mt-2 rounded-md border border-rose-500/20 bg-rose-500/10 px-2.5 py-2">
            <p className="text-xs text-rose-200">{error}</p>
            <button
              type="button"
              onClick={() => void load()}
              className="mt-1.5 rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-ink-500 hover:text-white"
            >
              Try again
            </button>
          </div>
        ) : (
          <p className="mt-2 text-xs text-slate-500">Loading devices…</p>
        )
      ) : (
        <ul className="mt-2 space-y-1.5">
          {sessions.map((session) => (
            <li
              key={session.id}
              className="flex flex-wrap items-center gap-2 rounded-md border border-ink-700 bg-ink-900/60 px-2.5 py-2"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-slate-200">
                  {session.device}
                  {session.current ? (
                    <span className="ml-2 rounded bg-tide-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-tide-200">
                      This device
                    </span>
                  ) : null}
                </p>
                <p className="truncate text-[11px] text-slate-500">
                  Signed in {new Date(session.createdAt).toLocaleString()} · Last active{' '}
                  {new Date(session.lastSeenAt).toLocaleString()}
                </p>
              </div>
              {!session.current ? (
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void signOutOne(session)}
                  className="rounded-[4px] border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                >
                  Sign out
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 ? (
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => void signOutOthers()}
          className="mt-2 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
        >
          Sign out all other devices
        </button>
      ) : null}
      {logins.length > 0 ? (
        <div className="mt-3 border-t border-ink-700 pt-2">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
            Recent sign-ins
          </p>
          <ul className="mt-1 space-y-0.5 text-[11px] text-slate-400">
            {logins.slice(0, 5).map((login) => (
              <li key={login.id} className="truncate">
                {login.device} · {new Date(login.at).toLocaleString()}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
