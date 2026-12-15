import { useEffect, useState } from 'react';
import { ArrowLeft, BarChart3, Check, Flag, Mail, RotateCcw, Server, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { Logo } from './ui';

type Report = Awaited<ReturnType<typeof api.operatorReports>>['reports'][number];
type Note = Awaited<ReturnType<typeof api.operatorContact>>['messages'][number];
type ListedServer = Awaited<ReturnType<typeof api.operatorDirectory>>['servers'][number];
type Numbers = Awaited<ReturnType<typeof api.adminMetrics>>;

/** The operator inbox: reports and private contact messages. */
export function AdminPage() {
  const [reports, setReports] = useState<Report[] | null>(null);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [servers, setServers] = useState<ListedServer[] | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'reports' | 'contact' | 'servers' | 'numbers'>('reports');
  const [numbers, setNumbers] = useState<Numbers | null>(null);
  const [numbersError, setNumbersError] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingNote, setSavingNote] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'Operator inbox — Cove';
    window.scrollTo(0, 0);
    let alive = true;
    Promise.all([api.operatorReports(), api.operatorContact(), api.operatorDirectory()])
      .then(([a, b, c]) => {
        if (!alive) return;
        setReports(a.reports);
        setNotes(b.messages);
        setServers(c.servers);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not open the inbox.');
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (tab !== 'numbers' || numbers) return;
    let alive = true;
    api
      .adminMetrics(14)
      .then((data) => {
        if (alive) setNumbers(data);
      })
      .catch((err: unknown) => {
        if (alive) setNumbersError(err instanceof Error ? err.message : 'Could not read the numbers.');
      });
    return () => {
      alive = false;
    };
  }, [tab, numbers]);

  async function toggleReport(report: Report) {
    setReports((list) =>
      (list ?? []).map((one) => (one.id === report.id ? { ...one, handled: !one.handled } : one)),
    );
    try {
      await api.markReport(report.id, { handled: !report.handled });
    } catch {
      setReports((list) =>
        (list ?? []).map((one) => (one.id === report.id ? { ...one, handled: report.handled } : one)),
      );
    }
  }

  async function saveReportNote(report: Report) {
    if (savingNote) return;
    setSavingNote(report.id);
    const value = noteDrafts[report.id] ?? report.operatorNote ?? '';
    try {
      const result = await api.markReport(report.id, {
        handled: report.handled,
        operatorNote: value,
      });
      setReports((list) =>
        (list ?? []).map((one) =>
          one.id === report.id ? { ...one, operatorNote: result.operatorNote } : one,
        ),
      );
      setNoteDrafts((current) => {
        const next = { ...current };
        delete next[report.id];
        return next;
      });
      setNotice('Private note saved.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not save the note.');
    }
    setSavingNote(null);
  }

  async function toggleNote(note: Note) {
    setNotes((list) =>
      (list ?? []).map((one) => (one.id === note.id ? { ...one, handled: !one.handled } : one)),
    );
    try {
      await api.markContact(note.id, !note.handled);
    } catch {
      setNotes((list) =>
        (list ?? []).map((one) => (one.id === note.id ? { ...one, handled: note.handled } : one)),
      );
    }
  }

  async function removeServer(server: ListedServer) {
    setRemoving(server.id);
    setError(null);
    setNotice(null);
    try {
      await api.removeFromDirectory(server.id);
      setServers((list) =>
        (list ?? []).map((one) => (one.id === server.id ? { ...one, blocked: true } : one)),
      );
      setNotice(
        `Removed ${server.name} from the public list. Its owner cannot list it again until you restore it.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove that server.');
    }
    setRemoving(null);
  }

  async function restoreServer(server: ListedServer) {
    setRestoring(server.id);
    setError(null);
    setNotice(null);
    try {
      await api.restoreDirectory(server.id);
      // A restored server is private, so it leaves this list. Its owner can
      // choose to list it again.
      setServers((list) => (list ?? []).filter((one) => one.id !== server.id));
      setNotice(
        `${server.name} can be listed again. It stays off the list until its owner lists it.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not restore that server.');
    }
    setRestoring(null);
  }

  const openReports = (reports ?? []).filter((one) => !one.handled).length;
  const openNotes = (notes ?? []).filter((one) => !one.handled).length;

  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-10 sm:px-8">
      <div className="mx-auto w-full max-w-3xl">
        <div className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <Logo size={30} />
        </div>

        <h1 className="mt-8 font-display text-3xl font-semibold tracking-tight text-white">
          Operator inbox
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          Reports, private messages and the public directory. Only this account can read and
          change these.
        </p>

        <a
          href="/api/admin/users.csv"
          className="mt-4 inline-flex items-center gap-2 rounded-lg border border-ink-600 px-3 py-2 text-sm text-slate-200 transition hover:border-ink-500 hover:text-white"
        >
          Download the people list (CSV)
        </a>

        {error ? (
          <div className="mt-6 rounded-lg border border-rose-500/40 bg-rose-500/10 p-4 text-sm text-rose-200">
            {error}
          </div>
        ) : null}

        <div className="mt-6 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setTab('reports')}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'reports' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Flag size={15} /> Reports
            {openReports > 0 ? (
              <span className="rounded-full bg-rose-500/20 px-1.5 text-[11px] text-rose-200">{openReports}</span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => setTab('contact')}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'contact' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Mail size={15} /> Contact
            {openNotes > 0 ? (
              <span className="rounded-full bg-tide-500/20 px-1.5 text-[11px] text-tide-200">{openNotes}</span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => setTab('servers')}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'servers' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Server size={15} /> Public servers
          </button>
          <button
            type="button"
            onClick={() => setTab('numbers')}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'numbers' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <BarChart3 size={15} /> First week
          </button>
        </div>

        {notice ? (
          <p className="mt-4 rounded-lg border border-tide-500/30 bg-tide-500/10 px-3 py-2 text-xs text-tide-100">
            {notice}
          </p>
        ) : null}

        {tab === 'reports' ? (
          <ul className="mt-4 space-y-2">
            {reports === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
            {reports?.length === 0 ? (
              <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
                No reports yet.
              </li>
            ) : null}
            {reports?.map((report) => (
              <li
                key={report.id}
                className={`rounded-lg border p-3 ${
                  report.handled ? 'border-ink-700 bg-ink-850/60 opacity-60' : 'border-ink-700 bg-ink-850'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span className="rounded bg-ink-900/70 px-1.5 py-0.5 font-medium text-rose-200">
                    {report.reason}
                  </span>
                  <span>{new Date(report.createdAt).toLocaleString()}</span>
                  {report.guildName ? <span>in {report.guildName}</span> : null}
                  {report.dmName ? <span>in {report.dmName}</span> : null}
                </div>
                <p className="mt-1.5 text-sm text-slate-200">
                  {report.reporter.displayName}{' '}
                  <span className="text-slate-500">@{report.reporter.username}</span>
                  {report.target ? (
                    <>
                      {' '}
                      reported{' '}
                      <span className="text-slate-100">
                        {report.target.displayName}{' '}
                        <span className="text-slate-500">@{report.target.username}</span>
                      </span>
                    </>
                  ) : report.dmName ? (
                    <> reported this group</>
                  ) : null}
                </p>
                {report.note ? (
                  <p className="mt-1 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs leading-relaxed text-slate-300">
                    {report.note}
                  </p>
                ) : null}
                {report.context ? (
                  <div className="mt-2 space-y-1.5 rounded-lg border border-ink-700 bg-ink-900/50 p-2 text-xs text-slate-300">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      {report.context.message ? 'Reported message' : 'Conversation at report time'}
                      {report.context.channelName ? ` · #${report.context.channelName}` : ''}
                      {report.context.guildName ? ` · ${report.context.guildName}` : ''}
                    </p>
                    {report.context.message ? (
                      <p className="whitespace-pre-line rounded bg-ink-950/50 p-2 text-slate-100">
                        <span className="font-semibold">{report.context.message.author}:</span>{' '}
                        {report.context.message.content}
                      </p>
                    ) : null}
                    {report.context.nearby && report.context.nearby.length > 0 ? (
                      <div className="space-y-0.5 text-[11px] text-slate-400">
                        <p className="text-[10px] uppercase tracking-wide text-slate-500">Nearby</p>
                        {report.context.nearby.map((line) => (
                          <p key={line.id ?? `${line.createdAt}-${line.author}`} className="truncate">
                            <span className="text-slate-300">{line.author}:</span> {line.content}
                          </p>
                        ))}
                      </div>
                    ) : null}
                    {report.context.members && report.context.members.length > 0 ? (
                      <p className="text-[11px] text-slate-400">
                        Members: {report.context.members.join(', ')}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void toggleReport(report)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white"
                  >
                    <Check size={12} /> {report.handled ? 'Mark as new' : 'Mark handled'}
                  </button>
                </div>
                <div className="mt-2">
                  <label
                    htmlFor={`report-note-${report.id}`}
                    className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500"
                  >
                    Private operator note
                  </label>
                  <textarea
                    id={`report-note-${report.id}`}
                    rows={2}
                    maxLength={1000}
                    value={noteDrafts[report.id] ?? report.operatorNote ?? ''}
                    onChange={(event) =>
                      setNoteDrafts((current) => ({ ...current, [report.id]: event.target.value }))
                    }
                    placeholder="Only operators can see this note."
                    className="w-full rounded-lg border border-ink-700 bg-ink-900/70 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-tide-500/60"
                  />
                  <button
                    type="button"
                    disabled={savingNote === report.id}
                    onClick={() => void saveReportNote(report)}
                    className="mt-1 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white disabled:opacity-50"
                  >
                    {savingNote === report.id ? 'Saving…' : 'Save note'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : tab === 'contact' ? (
          <ul className="mt-4 space-y-2">
            {notes === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
            {notes?.length === 0 ? (
              <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
                No private messages yet.
              </li>
            ) : null}
            {notes?.map((note) => (
              <li
                key={note.id}
                className={`rounded-lg border p-3 ${
                  note.handled ? 'border-ink-700 bg-ink-850/60 opacity-60' : 'border-ink-700 bg-ink-850'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span className="rounded bg-ink-900/70 px-1.5 py-0.5 font-medium text-tide-200">
                    {note.topic}
                  </span>
                  <span>{new Date(note.createdAt).toLocaleString()}</span>
                </div>
                <p className="mt-1.5 text-sm text-slate-200">
                  {note.user.displayName}{' '}
                  <span className="text-slate-500">@{note.user.username}</span>
                </p>
                <p className="mt-1 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs leading-relaxed text-slate-300">
                  {note.message}
                </p>
                <button
                  type="button"
                  onClick={() => void toggleNote(note)}
                  className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white"
                >
                  <Check size={12} /> {note.handled ? 'Mark as new' : 'Mark handled'}
                </button>
              </li>
            ))}
          </ul>
        ) : tab === 'servers' ? (
          <div className="mt-4 space-y-3">
            <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
              Any server on the public list can be removed here, even when you do not own it. A
              removal holds until you restore it: the owner cannot list the server again in the
              meantime. Both changes appear in that server's audit log, so its admins can see who
              did it and when.
            </p>
            <ul className="space-y-2">
              {servers === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
              {servers?.length === 0 ? (
                <li className="rounded-lg border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
                  No server is on the public list, and none is blocked.
                </li>
              ) : null}
              {servers?.map((server) => (
                <li key={server.id} className="rounded-lg border border-ink-700 bg-ink-850 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-100">
                        {server.name}
                        {server.blocked ? (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                            Blocked
                          </span>
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        by {server.owner.displayName}{' '}
                        <span className="text-slate-500">@{server.owner.username}</span> ·{' '}
                        {server.memberCount} {server.memberCount === 1 ? 'member' : 'members'}
                      </p>
                    </div>
                    {server.blocked ? (
                      <button
                        type="button"
                        disabled={restoring === server.id}
                        onClick={() => void restoreServer(server)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-tide-500/40 px-2 py-1 text-[11px] text-tide-200 transition hover:border-tide-400 hover:text-tide-100 disabled:opacity-50"
                      >
                        <RotateCcw size={12} />{' '}
                        {restoring === server.id ? 'Restoring…' : 'Allow to list again'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={removing === server.id}
                        onClick={() => void removeServer(server)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-rose-500/40 px-2 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-rose-100 disabled:opacity-50"
                      >
                        <Trash2 size={12} />{' '}
                        {removing === server.id ? 'Removing…' : 'Remove from list'}
                      </button>
                    )}
                  </div>
                  {server.blurb ? (
                    <p className="mt-1.5 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs leading-relaxed text-slate-300">
                      {server.blurb}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <NumbersPanel numbers={numbers} error={numbersError} />
        )}
      </div>
    </div>
  );
}

const METRIC_LABELS: [string, string][] = [
  ['visit', 'Visits'],
  ['signup', 'Signups'],
  ['active', 'Active'],
  ['join', 'Joins'],
  ['first_message', 'First msg'],
  ['invite', 'Invites'],
];

/**
 * The first-week counters. A day, a number and nothing that names a person.
 * "Active" counts a signed-in account once a day; "Visits" counts a browser
 * once a day from a salted hash that is not stored.
 */
function NumbersPanel({ numbers, error }: { numbers: Numbers | null; error: string | null }) {
  if (error) {
    return (
      <p className="mt-4 rounded-lg border border-rose-500/40 bg-rose-500/10 p-4 text-sm text-rose-200">
        {error}
      </p>
    );
  }
  if (!numbers) return <p className="mt-4 text-sm text-slate-500">Loading…</p>;

  const counts = new Map(numbers.rows.map((row) => [`${row.day}:${row.name}`, row.count]));
  const rates = numbers.rates ?? [];
  return (
    <div className="mt-4 space-y-3">
      <p className="rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-400">
        Counters only: no name, address or message. Use this to see where a new person stops
        between the home page, an account, a server and the first message.
      </p>

      <div className="grid gap-2 sm:grid-cols-3">
        {rates.map((step) => (
          <div key={step.id} className="rounded-lg border border-ink-700 bg-ink-850 p-3">
            <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
              {step.label}
            </p>
            <p className="mt-1 text-2xl font-semibold text-white">
              {step.rate === null ? '—' : `${step.rate}%`}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-400">
              {step.rate === null
                ? 'No data for this step yet.'
                : `${step.numerator} of ${step.denominator} in this period.`}
            </p>
          </div>
        ))}
      </div>
      <p className="text-[11px] leading-relaxed text-slate-500">
        These are event rates, not a person-by-person cohort. A rate can pass 100% when people who
        signed up earlier act in this period.
      </p>
      <div className="overflow-x-auto rounded-lg border border-ink-700">
        <table className="w-full min-w-[640px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-ink-700 bg-ink-850 text-[10px] uppercase tracking-[0.12em] text-slate-500">
              <th className="px-3 py-2 font-semibold">Day (UTC)</th>
              {METRIC_LABELS.map(([, label]) => (
                <th key={label} className="px-3 py-2 font-semibold">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...numbers.days].reverse().map((day) => (
              <tr key={day} className="border-b border-ink-800/60 last:border-0">
                <td className="px-3 py-2 font-mono text-[11px] text-slate-400">{day}</td>
                {METRIC_LABELS.map(([name]) => (
                  <td key={name} className="px-3 py-2 text-slate-200">
                    {counts.get(`${day}:${name}`) ?? 0}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
