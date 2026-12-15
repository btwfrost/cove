import { useCallback, useEffect, useRef } from 'react';
import { api } from './api';
import { store } from './store';

// A draft is kept on the server for the signed-in person, with a local copy so
// words survive a dropped connection or a closed tab. The local key includes
// the account id, so another account on the same browser cannot load or
// upload this person's draft.
const LOCAL_PREFIX = 'cove.draft:';

function localKey(userId: string, scope: string): string {
  return `${LOCAL_PREFIX}${userId || 'anonymous'}:${scope}`;
}

function readLocal(userId: string, scope: string): string {
  try {
    return localStorage.getItem(localKey(userId, scope)) ?? '';
  } catch {
    return '';
  }
}

function writeLocal(userId: string, scope: string, content: string) {
  try {
    if (content) localStorage.setItem(localKey(userId, scope), content);
    else localStorage.removeItem(localKey(userId, scope));
  } catch {
    /* storage can be blocked */
  }
}

type SetText = (next: string | ((current: string) => string)) => void;

/**
 * Loads the draft for one conversation and saves changes after a short pause.
 * Call it after the composer's own reset effect so a loaded draft is not wiped.
 */
export function useDraft(scope: string, value: string, setValue: SetText) {
  const userId = store.get().user?.id ?? '';
  const latest = useRef(value);
  latest.current = value;
  const loadedScope = useRef<string | null>(null);
  const timer = useRef<number | null>(null);
  const pending = useRef<{ scope: string; value: string } | null>(null);

  const persist = useCallback(
    (target: string, content: string) => {
      writeLocal(userId, target, content);
      void api.saveDraft(target, content).catch(() => undefined);
    },
    [userId],
  );

  useEffect(() => {
    loadedScope.current = null;
    let alive = true;
    const local = readLocal(userId, scope);
    if (local) setValue(local);
    api
      .drafts()
      .then((result) => {
        if (!alive) return;
        const server = result.drafts.find((item) => item.scope === scope)?.content ?? '';
        const current = latest.current;
        if (server) {
          if (!current.trim()) {
            writeLocal(userId, scope, server);
            setValue(server);
          } else if (current !== server) {
            // Words typed while the list loaded are newer than the server copy.
            persist(scope, current);
          }
        } else {
          const keep = current.trim() ? current : local;
          if (keep) {
            writeLocal(userId, scope, keep);
            if (!current.trim()) setValue(local);
            persist(scope, keep);
          }
        }
        loadedScope.current = scope;
      })
      .catch(() => {
        if (alive) loadedScope.current = scope;
      });
    return () => {
      alive = false;
    };
  }, [userId, scope, setValue, persist]);

  useEffect(() => {
    if (loadedScope.current !== scope) return;
    pending.current = { scope, value };
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      const job = pending.current;
      if (job) {
        pending.current = null;
        persist(job.scope, job.value);
      }
    }, 450);
  }, [value, scope, persist]);

  useEffect(() => {
    const flush = () => {
      if (timer.current) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      const job = pending.current;
      if (job) {
        pending.current = null;
        persist(job.scope, job.value);
      }
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [persist]);

  const clear = useCallback(() => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    pending.current = null;
    writeLocal(userId, scope, '');
    void api.saveDraft(scope, '').catch(() => undefined);
    setValue('');
  }, [userId, scope, setValue]);

  return { clear };
}
