import { useEffect, useState } from 'react';
import { ArrowLeft, BarChart3, Flag, History, Mail, Server, Users } from 'lucide-react';
import { api } from '../lib/api';
import { Logo } from './ui';
import { AuditTab } from './admin/auditTab';
import { ContactTab } from './admin/contactTab';
import { NumbersPanel } from './admin/numbersPanel';
import { PeopleTab } from './admin/peopleTab';
import { ReportsTab } from './admin/reportsTab';
import { ServersTab } from './admin/serversTab';
import type { AdminTab, ListedServer, Note, Numbers, Report } from './admin/shared';

/** The operator inbox: reports and private contact messages. */
export function AdminPage() {
  const [reports, setReports] = useState<Report[] | null>(null);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [servers, setServers] = useState<ListedServer[] | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<AdminTab>('reports');
  const [numbers, setNumbers] = useState<Numbers | null>(null);
  const [numbersError, setNumbersError] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingNote, setSavingNote] = useState<string | null>(null);
  const [deletingMessage, setDeletingMessage] = useState<string | null>(null);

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

  async function deleteReportedMessage(report: Report) {
    if (deletingMessage || (!report.messageId && !report.dmMessageId)) return;
    if (!window.confirm('Delete the reported message for everyone?')) return;
    setDeletingMessage(report.id);
    setError(null);
    setNotice(null);
    try {
      const kind = report.dmMessageId ? 'dm' : 'channel';
      const messageId = report.dmMessageId ?? report.messageId ?? '';
      await api.deleteOperatorMessage(kind, messageId, 'Removed from operator report');
      setReports((list) =>
        (list ?? []).map((one) =>
          one.id === report.id
            ? {
                ...one,
                messageExists: one.messageId ? false : one.messageExists,
                dmMessageExists: one.dmMessageId ? false : one.dmMessageExists,
              }
            : one,
        ),
      );
      setNotice('The reported message was deleted for everyone.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete that message.');
    }
    setDeletingMessage(null);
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
            onClick={() => setTab('people')}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'people' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Users size={15} /> People
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
              tab === 'audit' ? 'bg-ink-650 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <History size={15} /> Audit log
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
          <ReportsTab
            reports={reports}
            noteDrafts={noteDrafts}
            savingNote={savingNote}
            onToggleReport={(report) => void toggleReport(report)}
            onSaveReportNote={(report) => void saveReportNote(report)}
            onNoteChange={(id, value) =>
              setNoteDrafts((current) => ({ ...current, [id]: value }))
            }
            onDeleteMessage={(report) => void deleteReportedMessage(report)}
            deletingMessage={deletingMessage}
          />
        ) : tab === 'contact' ? (
          <ContactTab notes={notes} onToggleNote={(note) => void toggleNote(note)} />
        ) : tab === 'servers' ? (
          <ServersTab
            servers={servers}
            removing={removing}
            restoring={restoring}
            onRemoveServer={(server) => void removeServer(server)}
            onRestoreServer={(server) => void restoreServer(server)}
            onNotice={setNotice}
            onError={setError}
          />
        ) : tab === 'people' ? (
          <PeopleTab onNotice={setNotice} onError={setError} />
        ) : tab === 'audit' ? (
          <AuditTab />
        ) : (
          <NumbersPanel numbers={numbers} error={numbersError} />
        )}
      </div>
    </div>
  );
}
