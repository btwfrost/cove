import { Check } from 'lucide-react';
import type { Report } from './shared';

type ReportsTabProps = {
  reports: Report[] | null;
  noteDrafts: Record<string, string>;
  savingNote: string | null;
  onToggleReport: (report: Report) => void;
  onSaveReportNote: (report: Report) => void;
  onNoteChange: (id: string, value: string) => void;
  onDeleteMessage: (report: Report) => void;
  deletingMessage: string | null;
};

export function ReportsTab({
  reports,
  noteDrafts,
  savingNote,
  onToggleReport,
  onSaveReportNote,
  onNoteChange,
  onDeleteMessage,
  deletingMessage,
}: ReportsTabProps) {
  return (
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
              onClick={() => onToggleReport(report)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white"
            >
              <Check size={12} /> {report.handled ? 'Mark as new' : 'Mark handled'}
            </button>
            {report.messageExists || report.dmMessageExists ? (
              <button
                type="button"
                disabled={deletingMessage === report.id}
                onClick={() => onDeleteMessage(report)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-2 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-rose-100 disabled:opacity-50"
              >
                {deletingMessage === report.id ? 'Deleting…' : 'Delete message'}
              </button>
            ) : report.messageId || report.dmMessageId ? (
              <span className="text-[11px] text-slate-500">Message removed</span>
            ) : null}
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
              onChange={(event) => onNoteChange(report.id, event.target.value)}
              placeholder="Only operators can see this note."
              className="w-full rounded-lg border border-ink-700 bg-ink-900/70 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-tide-500/60"
            />
            <button
              type="button"
              disabled={savingNote === report.id}
              onClick={() => onSaveReportNote(report)}
              className="mt-1 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-slate-300 transition hover:text-white disabled:opacity-50"
            >
              {savingNote === report.id ? 'Saving…' : 'Save note'}
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}
