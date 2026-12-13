import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Activity,
  Database,
  Hash,
  Mail,
  MessagesSquare,
  Radio,
  Server,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { Logo } from './ui';

type Status = Awaited<ReturnType<typeof api.status>>;

const POLL_MS = 60_000;

export function StatusPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    document.title = 'Status — Cove';
    window.scrollTo(0, 0);

    let alive = true;
    async function load() {
      try {
        const next = await api.status();
        if (!alive) return;
        setStatus(next);
        setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const email = describeEmail(status?.email.state);
  const healthy = Boolean(status?.ok && status.database !== 'down') && email.good && !failed;
  const state = failed ? 'unknown' : status ? (healthy ? 'up' : 'down') : 'loading';

  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-10 sm:px-8">
      <div className="mx-auto w-full max-w-3xl">
        <div className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <Logo size={30} />
        </div>

        <h1 className="mt-8 font-display text-3xl font-semibold tracking-tight text-white">Status</h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          Live health of the app, voice rooms and sign-in email. This page refreshes every minute.
          Account counts come from the last server start, so the free database can sleep.
        </p>

        <div
          className={`mt-6 flex items-center gap-3 rounded-2xl border p-4 ${
            state === 'up'
              ? 'border-tide-500/40 bg-tide-500/10'
              : state === 'down'
                ? 'border-rose-500/40 bg-rose-500/10'
                : 'border-ink-700 bg-ink-850'
          }`}
        >
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
              state === 'up' ? 'bg-tide-400' : state === 'down' ? 'bg-rose-400' : 'bg-slate-500'
            }`}
          />
          <div>
            <p className="text-sm font-semibold text-slate-100">
              {state === 'up'
                ? 'All systems working'
                : state === 'down'
                  ? 'A part of Cove needs attention'
                  : state === 'unknown'
                    ? 'Cannot reach the status API'
                    : 'Checking…'}
            </p>
            <p className="text-xs text-slate-400">
              {status ? `Version ${status.version} · checked ${new Date(status.checkedAt).toLocaleTimeString()}` : 'One moment.'}
            </p>
          </div>
        </div>

        {status && status.servers.length > 0 ? (
          <section
            aria-labelledby="servers-title"
            className="mt-4 rounded-2xl border border-ink-700 bg-ink-850 p-4"
          >
            <h2 id="servers-title" className="text-sm font-semibold text-slate-100">
              Where Cove runs
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              {status.regionName
                ? `The nearest machine answers you; this one was ${status.regionName}.`
                : 'The nearest machine answers each visitor.'}{' '}
              {`Checked ${status.checkedServers} of ${status.totalServers} places.`}
            </p>
            <p className="mt-1 text-[11px] text-slate-500">
              A check can be a few seconds old. Cove keeps each answer for a few seconds so a
              far machine is not asked again and again.
            </p>
            <ul className="mt-3 grid gap-2 sm:grid-cols-3">
              {status.servers.map((server) => (
                <li
                  key={server.code}
                  className="flex items-center gap-2 rounded-xl border border-ink-700 bg-ink-900 px-3 py-2"
                >
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      server.state === 'up'
                        ? 'bg-tide-400'
                        : server.state === 'down'
                          ? 'bg-rose-400'
                          : 'bg-slate-600'
                    }`}
                  />
                  <span className="flex-1 text-sm text-slate-200">{server.name}</span>
                  <span className="text-[11px] uppercase tracking-wide text-slate-500">
                    {server.state === 'up'
                      ? server.here
                        ? 'you are here'
                        : 'up'
                      : server.state === 'down'
                        ? 'down'
                        : 'not checked'}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          <Row
            icon={<Server size={16} />}
            label="App and API"
            value={failed ? 'unreachable' : status ? 'up' : 'checking'}
            good={!failed}
          />
          <Row
            icon={<Database size={16} />}
            label="Database at last start"
            value={status ? status.database : 'checking'}
            good={status?.database !== 'down'}
          />
          <Row
            icon={<Users size={16} />}
            label="Accounts"
            value={status?.data ? String(status.data.users) : '—'}
            good
          />
          <Row
            icon={<Hash size={16} />}
            label="Servers"
            value={status?.data ? String(status.data.guilds) : '—'}
            good
          />
          <Row
            icon={<MessagesSquare size={16} />}
            label="Messages"
            value={status?.data ? String(status.data.messages) : '—'}
            good
          />
          <Row
            icon={<Radio size={16} />}
            label="Open connections"
            value={status ? String(status.socket.connections) : '—'}
            good
          />
          <Row icon={<Activity size={16} />} label="Voice rooms in use" value={status ? String(status.voiceRooms) : '—'} good />
          <Row icon={<Mail size={16} />} label="Sign-in email" value={email.value} good={email.good} />
        </div>

        {status?.countsAt ? (
          <p className="mt-2 text-[11px] text-slate-500">
            Counts last updated {new Date(status.countsAt).toLocaleString()}.
          </p>
        ) : null}

        {!email.good ? (
          <div className="mt-4 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4">
            <p className="text-sm font-semibold text-rose-100">{email.title}</p>
            <p className="mt-1 text-xs leading-relaxed text-rose-200/80">
              {email.body}
              {status?.email?.lastSend
                ? ` Last try: ${new Date(status.email.lastSend.at).toLocaleString()}.`
                : ''}
            </p>
          </div>
        ) : null}

        <p className="mt-6 text-xs leading-relaxed text-slate-500">
          {status ? `The app has been running for ${formatUptime(status.uptimeSeconds)}.` : ''} If something
          looks wrong, send a private message from the contact page.
        </p>

        <nav className="mt-8 flex flex-wrap gap-4 border-t border-ink-700 pt-5 text-xs text-slate-500">
          <a href="/rules" className="hover:text-slate-200">
            Rules
          </a>
          <a href="/terms" className="hover:text-slate-200">
            Terms
          </a>
          <a href="/privacy" className="hover:text-slate-200">
            Privacy
          </a>
          <a href="/contact" className="hover:text-slate-200">
            Contact
          </a>
        </nav>
      </div>
    </div>
  );
}

function Row({
  icon,
  label,
  value,
  good,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  good: boolean;
}) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-ink-700 bg-ink-850 px-3 py-2.5">
      <span className={`shrink-0 ${good ? 'text-tide-300' : 'text-rose-300'}`}>{icon}</span>
      <span className="flex-1 text-sm text-slate-300">{label}</span>
      <span className="text-sm font-medium capitalize text-slate-100">{value}</span>
    </div>
  );
}

function describeEmail(state: Status['email']['state'] | undefined) {
  switch (state) {
    case 'inactive':
      return {
        value: 'sender inactive',
        good: false,
        title: 'Email codes are not being sent',
        body: 'The Mailjet sender is inactive. A new account cannot verify its email until the sender is active.',
      };
    case 'failed':
      return {
        value: 'last send failed',
        good: false,
        title: 'Email codes may not be sent',
        body: 'The last attempt to send an email failed. A new account may not get its code.',
      };
    case 'error':
      return {
        value: 'check failed',
        good: false,
        title: 'Cannot check sign-in email',
        body: 'Cove could not confirm that sign-in email works. This can be a short network problem; if it stays red, contact the operator.',
      };
    case 'ok':
      return { value: 'working', good: true, title: '', body: '' };
    case 'off':
      return { value: 'not set up', good: true, title: '', body: '' };
    default:
      return { value: 'checking', good: true, title: '', body: '' };
  }
}

function formatUptime(seconds: number) {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}
