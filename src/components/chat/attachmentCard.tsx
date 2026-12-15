import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FileText, Loader2, X } from 'lucide-react';
import type { Attachment } from '../../lib/types';

/** "2.4 MB" for a download card. */
export function formatBytes(size?: number | null): string {
  if (!size || size <= 0) return 'File';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

type PreviewKind = 'pdf' | 'text' | null;

function previewKind(attachment: Attachment): PreviewKind {
  const name = String(attachment.name ?? '');
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.(txt|md|markdown|csv|log|json|ya?ml)$/i.test(name)) return 'text';
  return null;
}

/** One file card. A PDF or a text file can be read in place; all can download. */
export function AttachmentCard({ attachment }: { attachment: Attachment }) {
  const kind = previewKind(attachment);
  const name = attachment.name || 'File';
  const [preview, setPreview] = useState(false);
  return (
    <>
      <div className="flex max-w-[340px] items-center gap-2.5 rounded-lg border border-ink-700 bg-ink-900 px-3 py-2.5">
        <FileText size={20} className="shrink-0 text-tide-300" />
        <span className="min-w-0 flex-1">
          {kind ? (
            <button
              type="button"
              onClick={() => setPreview(true)}
              title={`Read ${name}`}
              className="block max-w-full truncate text-left text-sm font-medium text-slate-200 hover:text-tide-200"
            >
              {name}
            </button>
          ) : (
            <span className="block truncate text-sm font-medium text-slate-200">{name}</span>
          )}
          <span className="text-[11px] text-slate-500">
            {formatBytes(attachment.size)}
            {kind === 'pdf' ? ' · PDF' : kind === 'text' ? ' · Text' : ''}
          </span>
        </span>
        <a
          href={attachment.url}
          download={attachment.name ?? undefined}
          title={`Download ${name}`}
          aria-label={`Download ${name}`}
          className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
        >
          <Download size={15} />
        </a>
      </div>
      {preview && kind ? (
        <AttachmentPreview attachment={attachment} kind={kind} onClose={() => setPreview(false)} />
      ) : null}
    </>
  );
}

function AttachmentPreview({
  attachment,
  kind,
  onClose,
}: {
  attachment: Attachment;
  kind: Exclude<PreviewKind, null>;
  onClose: () => void;
}) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'text'; text: string }
    | { status: 'pdf'; url: string }
  >({ status: 'loading' });

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(attachment.url, { credentials: 'same-origin' });
        if (!res.ok) throw new Error('The file could not be read.');
        const stated = Number(res.headers.get('content-length') ?? 0);
        if (kind === 'text') {
          if (stated > 2_000_000) throw new Error('This text file is too large to show here.');
          const text = await res.text();
          if (text.length > 300_000) throw new Error('This text file is too large to show here.');
          if (!cancelled) setState({ status: 'text', text });
        } else {
          if (stated > 35 * 1024 * 1024) throw new Error('This PDF is too large to show here.');
          const blob = await res.blob();
          if (blob.size > 35 * 1024 * 1024) throw new Error('This PDF is too large to show here.');
          // A file named .pdf must really start with the PDF signature before
          // the browser's PDF viewer opens it.
          const head = await blob.slice(0, 5).text();
          if (head !== '%PDF-') throw new Error('That file is not a PDF.');
          objectUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
          if (cancelled) {
            URL.revokeObjectURL(objectUrl);
            return;
          }
          setState({ status: 'pdf', url: objectUrl });
        }
      } catch (error) {
        if (!cancelled) {
          setState({
            status: 'error',
            message: error instanceof Error ? error.message : 'The file could not be read.',
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.url, kind]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const name = attachment.name || 'File';
  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-3 sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={name}
        className="flex max-h-full w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-ink-650 bg-ink-800 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-ink-700 px-3 py-2">
          <FileText size={15} className="shrink-0 text-tide-300" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-200">{name}</span>
          <a
            href={attachment.url}
            download={attachment.name ?? undefined}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
            title="Download"
            aria-label="Download"
          >
            <Download size={15} />
          </a>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
            title="Close the preview"
            aria-label="Close the preview"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-ink-900 p-3">
          {state.status === 'loading' ? (
            <div className="flex h-40 items-center justify-center gap-2 text-sm text-slate-400">
              <Loader2 size={16} className="animate-spin" /> Opening the file…
            </div>
          ) : state.status === 'error' ? (
            <p className="px-2 py-8 text-center text-sm text-rose-300">{state.message}</p>
          ) : state.status === 'text' ? (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-slate-200">
              {state.text}
            </pre>
          ) : (
            <iframe
              src={state.url}
              title={name}
              className="h-[70vh] w-full rounded-lg border border-ink-700 bg-white"
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
