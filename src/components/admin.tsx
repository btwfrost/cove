import { useEffect, useState } from 'react';
import { ArrowLeft, Check, Flag, Mail } from 'lucide-react';
import { api } from '../lib/api';
import { Logo } from './ui';

type Report = Awaited<ReturnType<typeof api.operatorReports>>['reports'][number];
type Note = Awaited<ReturnType<typeof api.operatorContact>>['messages'][number];

/** The operator inbox: reports and private contact messages. */
export function AdminPage() {
  const [reports, setReports] = useState<Report[] | null>(null);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'reports' | 'contact'>('reports');

  useEffect(() => {
    document.title = 'Operator inbox — Cove';
    window.scrollTo(0, 0);
    let alive = true;
    Promise.all([api.operatorReports(), api.operatorContact()])
      .then(([a, b]) => {
        if (!alive) return;
        setReports(a.reports);
        setNotes(b.messages);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not open the inbox.');
      });
    return () => {
      alive = false;
    };
  }, []);

  async function toggleReport(report: Report) {
    setReports((list) =>
      (list ?? []).map((one) => (one.id === report.id ? { ...one, handled: !one.handled } : one)),
    );
    try {
      await api.markReport(report.id, !report.handled);
    } catch {
      setReports((list) =>
        (list ?? []).map((one) => (one.id === report.id ? { ...one, handled: report.handled } : one)),
      );
    }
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
          Reports and private messages sent to you. Only this account can read them.
        </p>

        <a
          href="/api/admin/users.csv"
          className="mt-4 inline-flex items-center gap-2 rounded-xl border border-ink-600 px-3 py-2 text-sm text-slate-200 transition hover:border-ink-500 hover:text-white"
        >
          Download the people list (CSV)
        </a>

        {error ? (
          <div className="mt-6 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4 text-sm text-rose-200">
            {error}
          </div>
        ) : null}

        <div className="mt-6 flex gap-2">
          <button
            type="button"
            onClick={() => setTab('reports')}
            className={`flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-medium transition ${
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
            className={`flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-medium transition ${
              tab === 'contact' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Mail size={15} /> Contact
            {openNotes > 0 ? (
              <span className="rounded-full bg-tide-500/20 px-1.5 text-[11px] text-tide-200">{openNotes}</span>
            ) : null}
          </button>
        </div>

        {tab === 'reports' ? (
          <ul className="mt-4 space-y-2">
            {reports === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
            {reports?.length === 0 ? (
              <li className="rounded-xl border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
                No reports yet.
              </li>
            ) : null}
            {reports?.map((report) => (
              <li
                key={report.id}
                className={`rounded-xl border p-3 ${
                  report.handled ? 'border-ink-700 bg-ink-850/60 opacity-60' : 'border-ink-700 bg-ink-850'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span className="rounded bg-ink-900/70 px-1.5 py-0.5 font-medium text-rose-200">
                    {report.reason}
                  </span>
                  <span>{new Date(report.createdAt).toLocaleString()}</span>
                  {report.guildName ? <span>in {report.guildName}</span> : null}
                </div>
                <p className="mt-1.5 text-sm text-slate-200">
                  {report.reporter.displayName}{' '}
                  <span className="text-slate-500">@{report.reporter.username}</span>
                  {report.target ? (
                    <>
                      {' '}reported{' '}
                      <span className="text-slate-100">
                        {report.target.displayName}{' '}
                        <span className="text-slate-500">@{report.target.username}</span>
                      </span>
                    </>
                  ) : null}
                </p>
                {report.note ? (
                  <p className="mt-1 whitespace-pre-line rounded-lg bg-ink-900/60 p-2 text-xs leading-relaxed text-slate-300">
                    {report.note}
                  </p>
                ) : null}
                <button
                  type="button"
                  onClick={() => void toggleReport(report)}
                  className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white"
                >
                  <Check size={12} /> {report.handled ? 'Mark as new' : 'Mark handled'}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="mt-4 space-y-2">
            {notes === null ? <li className="text-sm text-slate-500">Loading…</li> : null}
            {notes?.length === 0 ? (
              <li className="rounded-xl border border-ink-700 bg-ink-850 p-4 text-sm text-slate-400">
                No private messages yet.
              </li>
            ) : null}
            {notes?.map((note) => (
              <li
                key={note.id}
                className={`rounded-xl border p-3 ${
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
        )}
      </div>
    </div>
  );
}
