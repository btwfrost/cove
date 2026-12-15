import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Logo } from '../ui';

/** Opens a group invite link: joins once, then replaces the address. */
export function DmInviteJoin({ code }: { code: string }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setBusy(true);
    setError(null);
    api
      .joinDmInviteLink(code)
      .then((result) => {
        if (!alive) return;
        // A full replace opens the workspace on the group thread and reloads
        // the conversation list. replaceState alone leaves the invite screen
        // mounted, because the app shell only reads the path on a full load.
        window.location.replace(`/dm/${result.dm.id}`);
      })
      .catch((reason) => {
        if (!alive) return;
        setError(reason instanceof Error ? reason.message : 'That invite link did not work.');
        setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [code, attempt]);

  return (
    <div className="flex min-h-[100dvh] w-full flex-col items-center justify-center gap-4 bg-ink-900 px-6 text-center">
      <Logo size={56} />
      <h1 className="font-display text-xl font-semibold text-white">Group invitation</h1>
      {busy ? (
        <p className="text-sm text-slate-400">Joining the group…</p>
      ) : (
        <>
          <p className="max-w-sm text-sm leading-relaxed text-rose-200">
            {error ?? 'That invite link did not work.'}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
              className="rounded-[4px] bg-tide-400 px-4 py-2 text-sm font-semibold text-white transition hover:bg-tide-500"
            >
              Try again
            </button>
            <a
              href="/dms"
              className="rounded-[4px] border border-ink-600 px-4 py-2 text-sm font-medium text-slate-300 transition hover:text-white"
            >
              Open messages
            </a>
          </div>
        </>
      )}
    </div>
  );
}
