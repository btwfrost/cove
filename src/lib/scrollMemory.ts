/**
 * A chat remembers where the reader was across a refresh and an app restart.
 * localStorage is used first because the Windows app closes its window without
 * unloading the page, and sessionStorage would be lost. A short age limit keeps
 * an old position from surprising someone days later.
 */
const PREFIX = 'cove:scroll:';
const KEEP_MS = 12 * 60 * 60_000;

type Saved = { top: number; bottom: number; at: number };

function key(id: string) {
  return `${PREFIX}${id}`;
}

function readRaw(id: string): string | null {
  try {
    const local = localStorage.getItem(key(id));
    if (local) return local;
  } catch {
    /* storage can be blocked */
  }
  try {
    return sessionStorage.getItem(key(id));
  } catch {
    return null;
  }
}

export function readScroll(id: string): Saved | null {
  try {
    const raw = readRaw(id);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Saved>;
    if (
      typeof value.top !== 'number' ||
      typeof value.bottom !== 'number' ||
      typeof value.at !== 'number' ||
      Date.now() - value.at > KEEP_MS
    ) {
      localStorage.removeItem(key(id));
      sessionStorage.removeItem(key(id));
      return null;
    }
    return { top: Math.max(0, value.top), bottom: Math.max(0, value.bottom), at: value.at };
  } catch {
    return null;
  }
}

export function saveScroll(id: string, node: HTMLElement | null) {
  if (!node) return;
  try {
    const value: Saved = {
      top: node.scrollTop,
      bottom: node.scrollHeight - node.scrollTop - node.clientHeight,
      at: Date.now(),
    };
    const raw = JSON.stringify(value);
    localStorage.setItem(key(id), raw);
    // Keep the old tab-scoped copy too, so a browser with localStorage blocked
    // still restores after a refresh.
    try {
      sessionStorage.setItem(key(id), raw);
    } catch {
      /* ignore */
    }
  } catch {
    try {
      sessionStorage.setItem(
        key(id),
        JSON.stringify({
          top: node.scrollTop,
          bottom: node.scrollHeight - node.scrollTop - node.clientHeight,
          at: Date.now(),
        }),
      );
    } catch {
      /* a full or blocked storage must never stop the chat */
    }
  }
}
