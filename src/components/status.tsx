import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Activity,
  Check,
  Database,
  Globe,
  Hash,
  Mail,
  MessagesSquare,
  Network,
  Radio,
  Server,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { STATUS_COPY } from '../../shared/publicContent.js';
import {
  countsText,
  emailAlertBody,
  peerView,
  regionSummaryText,
  regionView,
  serviceRows,
  statusSummary,
  uptimeSentence,
} from '../../shared/statusView.js';
import { Logo } from './ui';

type Status = Awaited<ReturnType<typeof api.status>>;
type Region = Status['servers'][number];
type Tone = 'good' | 'bad' | 'plain';

const POLL_MS = 60_000;

const SERVICE_ICONS: Record<string, React.ReactNode> = {
  'svc-app': <Server size={16} />,
  'svc-db': <Database size={16} />,
  'svc-users': <Users size={16} />,
  'svc-guilds': <Hash size={16} />,
  'svc-messages': <MessagesSquare size={16} />,
  'svc-connections': <Radio size={16} />,
  'svc-voice': <Activity size={16} />,
  'svc-peers': <Network size={16} />,
  'svc-email': <Mail size={16} />,
};

const PEER_ICONS: Record<string, React.ReactNode> = {
  'peer-answered': <Network size={16} />,
  'peer-drift': <Activity size={16} />,
  'peer-errors': <Radio size={16} />,
  'peer-duplicates': <MessagesSquare size={16} />,
};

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

  const summary = statusSummary(status, failed);
  const { email, state, title, detail, regionsDown, allChecked } = summary;
  const peer = peerView(status, failed);
  const counts = countsText(status?.countsAt);

  return (
    <div className="public-page min-h-[100dvh] bg-[#111214] px-5 py-8 sm:px-8 sm:py-10">
      <a className="public-skip-link" href="#main">
        Skip to content
      </a>
      <main id="main" tabIndex={-1} className="public-main mx-auto w-full max-w-3xl">
        <div className="flex items-center justify-between gap-4">
          <a
            href="/"
            className="inline-flex items-center gap-2 rounded-[4px] text-sm text-[#b5bac1] transition hover:text-[#f2f3f5]"
          >
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <div className="flex items-center gap-3">
            <Logo size={28} />
            <a
              href="/app"
              className="rounded-[4px] bg-[#5865f2] px-3.5 py-2 text-sm font-semibold text-white transition hover:bg-[#4752c4]"
            >
              Open Cove
            </a>
          </div>
        </div>

        <h1 className="mt-8 text-3xl font-bold tracking-tight text-[#f2f3f5] sm:text-[34px]">
          {STATUS_COPY.title}
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-[#b5bac1]">{STATUS_COPY.intro}</p>

        <div
          className={`mt-6 flex items-center gap-4 rounded-lg border p-4 sm:p-5 ${
            state === 'up'
              ? 'border-[#23a55a]/40 bg-[#23a55a]/10'
              : state === 'down'
                ? 'border-[#f23f43]/40 bg-[#f23f43]/10'
                : state === 'partial'
                  ? 'border-[#f0b232]/40 bg-[#f0b232]/10'
                  : 'border-[#2b2d31] bg-[#1e1f22]'
          }`}
          role="status"
        >
          <span
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
              state === 'up'
                ? 'bg-[#23a55a] text-white'
                : state === 'down'
                  ? 'bg-[#f23f43] text-white'
                  : state === 'partial'
                    ? 'bg-[#f0b232] text-[#111214]'
                    : 'bg-[#4e5058] text-[#dbdee1]'
            }`}
          >
            {state === 'up' ? (
              <Check size={22} strokeWidth={3} />
            ) : (
              <Activity size={20} />
            )}
          </span>
          <div className="min-w-0">
            <p className="text-base font-bold text-[#f2f3f5]">{title}</p>
            <p className="mt-0.5 text-xs text-[#b5bac1]">{detail}</p>
          </div>
        </div>

        {status && status.servers.length > 0 ? (
          <section
            aria-labelledby="servers-title"
            className="mt-4 rounded-lg border border-[#2b2d31] bg-[#1e1f22] p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2
                  id="servers-title"
                  className="flex items-center gap-2 text-sm font-semibold text-[#f2f3f5]"
                >
                  <Globe size={15} className="text-[#949ba4]" />
                  Where Cove runs
                </h2>
                <p className="mt-1 text-xs text-[#b5bac1]">{regionSummaryText(status)}</p>
              </div>
              <span
                className={`shrink-0 rounded-[4px] border px-2 py-1 text-[11px] font-semibold ${
                  allChecked && regionsDown === 0
                    ? 'border-[#23a55a]/30 bg-[#23a55a]/10 text-[#57f287]'
                    : regionsDown > 0
                      ? 'border-[#f23f43]/30 bg-[#f23f43]/10 text-[#fa777c]'
                      : 'border-[#f0b232]/30 bg-[#f0b232]/10 text-[#f0b232]'
                }`}
              >
                {status.checkedServers} / {status.totalServers} up
              </span>
            </div>

            <ul className="mt-4 grid gap-2 sm:grid-cols-2">
              {status.servers.map((server) => (
                <RegionCard key={server.code} server={server} />
              ))}
            </ul>

            <p className="mt-3 text-[11px] leading-relaxed text-[#80848e]">
              A check can be a few seconds old. Cove keeps each answer for a few seconds so a far
              machine is not asked again and again.
            </p>
          </section>
        ) : null}

        {status ? (
          <section
            aria-labelledby="peers-title"
            className="mt-4 rounded-lg border border-[#2b2d31] bg-[#1e1f22] p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2
                  id="peers-title"
                  className="flex items-center gap-2 text-sm font-semibold text-[#f2f3f5]"
                >
                  <Network size={15} className="text-[#949ba4]" />
                  Peer health
                </h2>
                <p className="mt-1 text-xs text-[#b5bac1]">{peer.summary}</p>
              </div>
              <span
                className={`shrink-0 rounded-[4px] border px-2 py-1 text-[11px] font-semibold ${
                  peer.tone === 'good'
                    ? 'border-[#23a55a]/30 bg-[#23a55a]/10 text-[#57f287]'
                    : peer.tone === 'bad'
                      ? 'border-[#f23f43]/30 bg-[#f23f43]/10 text-[#fa777c]'
                      : 'border-[#4e5058]/40 bg-[#2b2d31] text-[#b5bac1]'
                }`}
              >
                {peer.label}
              </span>
            </div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {peer.rows.map((row) => (
                <Row
                  key={row.id}
                  icon={PEER_ICONS[row.id]}
                  label={row.label}
                  value={row.value}
                  tone={row.tone}
                />
              ))}
            </div>
          </section>
        ) : null}

        <h2 className="mt-6 text-sm font-semibold text-[#f2f3f5]">Services</h2>
        <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
          {serviceRows(status, failed).map((row) => (
            <Row
              key={row.id}
              icon={SERVICE_ICONS[row.id]}
              label={row.label}
              value={row.value}
              tone={row.tone}
            />
          ))}
        </div>

        {counts ? <p className="mt-2 text-[11px] text-[#80848e]">{counts}</p> : null}

        {!email.good ? (
          <div className="mt-4 rounded-lg border border-[#f23f43]/40 bg-[#f23f43]/10 p-4">
            <p className="text-sm font-semibold text-[#ffb3b5]">{email.title}</p>
            <p className="mt-1 text-xs leading-relaxed text-[#f2b8ba]">
              {emailAlertBody(status, email)}
            </p>
          </div>
        ) : null}

        <p className="mt-6 text-xs leading-relaxed text-[#80848e]">
          {uptimeSentence(status)} If something looks wrong, send a private message from the
          contact page.
        </p>

        <nav className="mt-8 flex flex-wrap gap-4 border-t border-[#2b2d31] pt-5 text-xs text-[#949ba4]">
          <a href="/rules" className="hover:text-[#dbdee1]">
            Rules
          </a>
          <a href="/terms" className="hover:text-[#dbdee1]">
            Terms
          </a>
          <a href="/privacy" className="hover:text-[#dbdee1]">
            Privacy
          </a>
          <a href="/contact" className="hover:text-[#dbdee1]">
            Contact
          </a>
        </nav>
      </main>
    </div>
  );
}

function RegionCard({ server }: { server: Region }) {
  const view = regionView(server);
  return (
    <li className="rounded-md border border-[#2b2d31] bg-[#111214] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: view.dot }}
        />
        <span className="truncate text-sm font-medium text-[#f2f3f5]">{server.name}</span>
        <span
          className="ml-auto shrink-0 text-[10px] font-semibold uppercase tracking-wide"
          style={{ color: view.color }}
        >
          {view.label}
        </span>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 pl-4">
        <span className="truncate text-[11px] text-[#949ba4]">
          {server.blurb || 'A machine near you'}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[10px] uppercase text-[#6d6f78]">
          {server.code}
          {server.rttMs !== null && !server.here ? ` · ${server.rttMs} ms` : ''}
        </span>
      </div>
    </li>
  );
}

function Row({
  icon,
  label,
  value,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tone: Tone;
}) {
  return (
    <div className="flex items-center gap-3 rounded-md border border-[#2b2d31] bg-[#1e1f22] px-3 py-2.5">
      <span
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#2b2d31] ${
          tone === 'bad' ? 'text-[#fa777c]' : 'text-[#b5bac1]'
        }`}
      >
        {icon}
      </span>
      <span className="flex-1 text-sm text-[#dbdee1]">{label}</span>
      <span
        className={`text-sm font-semibold ${
          tone === 'good'
            ? 'text-[#57f287]'
            : tone === 'bad'
              ? 'text-[#fa777c]'
              : 'text-[#f2f3f5]'
        }`}
      >
        {value}
      </span>
    </div>
  );
}

