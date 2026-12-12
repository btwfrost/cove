/**
 * A chat remembers where the reader was across a page reload. The position
 * lives in sessionStorage, so it lasts for this tab and not forever.
 */
const PREFIX = 'cove:scroll:';
const KEEP_MS = 12 * 60 * 60_000;

type Saved = { top: number; bottom: number; at: number };

function key(id: string) {
  return `${PREFIX}${id}`;
}

export function readScroll(id: string): Saved | null {
  try {
    const raw = sessionStorage.getItem(key(id));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Saved>;
    if (
      typeof value.top !== 'number' ||
      typeof value.bottom !== 'number' ||
      typeof value.at !== 'number' ||
      Date.now() - value.at > KEEP_MS
    ) {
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
    sessionStorage.setItem(key(id), JSON.stringify(value));
  } catch {
    /* a full or blocked storage must never stop the chat */
  }
}
