/**
 * A chat remembers where the reader was across a refresh and an app restart.
 * localStorage is used first because the Windows app closes its window without
 * unloading the page, and sessionStorage would be lost. A short age limit keeps
 * an old position from surprising someone days later.
 *
 * A pixel offset alone is not enough: a refresh loads only the newest page of
 * messages, so an offset from a taller, older list clamps to the bottom. The
 * saved anchor names the first visible message and its offset from the top of
 * the list. The list can then fetch older pages until that message is back.
 */
const PREFIX = 'cove:scroll:';
const KEEP_MS = 12 * 60 * 60_000;

export type SavedScroll = {
  top: number;
  bottom: number;
  at: number;
  /** The first message the reader could see, when the list has messages. */
  anchorId?: string;
  /** That message's top edge, in pixels from the top of the scroll box. */
  anchorOffset?: number;
  /** The reader was at the newest message when this was saved. */
  atBottom?: boolean;
};

function key(id: string) {
  return `${PREFIX}${id}`;
}

// A browser may restore a nested scroll box after the app has already put the
// reader back. Take that job away from the browser and keep the newest value
// of the two stores.
if (typeof history !== 'undefined' && 'scrollRestoration' in history) {
  try {
    history.scrollRestoration = 'manual';
  } catch {
    /* older WebViews can refuse this */
  }
}

function readRaw(id: string): string | null {
  const values: { raw: string; at: number }[] = [];
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const storage = window[name];
      const raw = storage.getItem(key(id));
      if (!raw) continue;
      const at = Number((JSON.parse(raw) as { at?: unknown }).at);
      values.push({ raw, at: Number.isFinite(at) ? at : 0 });
    } catch {
      /* storage can be blocked or hold junk */
    }
  }
  values.sort((a, b) => b.at - a.at);
  return values[0]?.raw ?? null;
}

export function readScroll(id: string): SavedScroll | null {
  try {
    const raw = readRaw(id);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<SavedScroll>;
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
    const saved: SavedScroll = {
      top: Math.max(0, value.top),
      bottom: Math.max(0, value.bottom),
      at: value.at,
    };
    if (value.atBottom === true) saved.atBottom = true;
    if (
      typeof value.anchorId === 'string' &&
      value.anchorId.length > 0 &&
      value.anchorId.length <= 100 &&
      typeof value.anchorOffset === 'number' &&
      Number.isFinite(value.anchorOffset)
    ) {
      saved.anchorId = value.anchorId;
      saved.anchorOffset = value.anchorOffset;
    }
    return saved;
  } catch {
    return null;
  }
}

/** The message row at the top of the view, or the last row if all are above. */
function visibleAnchor(node: HTMLElement): HTMLElement | null {
  const box = node.getBoundingClientRect();
  const rows = node.querySelectorAll<HTMLElement>('[data-message-id]');
  let last: HTMLElement | null = null;
  for (const row of rows) {
    last = row;
    if (row.getBoundingClientRect().bottom > box.top + 1) return row;
  }
  return last;
}

function storeScroll(id: string, value: SavedScroll) {
  const raw = JSON.stringify(value);
  try {
    localStorage.setItem(key(id), raw);
  } catch {
    /* localStorage can be blocked or full; sessionStorage is the fallback */
  }
  try {
    sessionStorage.setItem(key(id), raw);
  } catch {
    /* a full or blocked storage must never stop the chat */
  }
}

export function saveScroll(id: string, node: HTMLElement | null) {
  if (!node) return;
  const rows = node.querySelectorAll<HTMLElement>('[data-message-id]');
  // The empty list can fire a scroll event while it is still loading. Do not
  // let that blank position replace a real saved one.
  if (rows.length === 0 && node.scrollHeight <= node.clientHeight + 1) return;
  try {
    const box = node.getBoundingClientRect();
    const anchor = visibleAnchor(node);
    const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    const value: SavedScroll = {
      top: node.scrollTop,
      bottom,
      at: Date.now(),
    };
    // A reader at the newest message wants the newest message after a reload,
    // not the first visible row from the old layout.
    if (bottom <= 24) value.atBottom = true;
    if (anchor?.dataset.messageId) {
      value.anchorId = anchor.dataset.messageId;
      value.anchorOffset = Math.round(anchor.getBoundingClientRect().top - box.top);
    }
    storeScroll(id, value);
  } catch {
    /* a measurement failure must never stop the chat */
  }
}

/**
 * Puts the saved message back at the same height in the list. Returns false
 * when that message is not loaded yet, so the caller can fetch an older page.
 */
export function applyAnchor(node: HTMLElement | null, saved: SavedScroll): boolean {
  if (!node || !saved.anchorId || typeof saved.anchorOffset !== 'number') return false;
  const anchor = [...node.querySelectorAll<HTMLElement>('[data-message-id]')].find(
    (row) => row.dataset.messageId === saved.anchorId,
  );
  if (!anchor) return false;
  const current = anchor.getBoundingClientRect().top - node.getBoundingClientRect().top;
  const delta = current - saved.anchorOffset;
  if (Number.isFinite(delta)) node.scrollTop += delta;
  return true;
}

/**
 * Restores the anchor and corrects it once more while pictures and the first
 * timestamp above it finish laying out. A real wheel, touch, key or pointer
 * input stops the corrections, so the reader is never pulled back.
 */
export function savedAtBottom(saved: SavedScroll): boolean {
  return saved.atBottom === true || saved.bottom <= 24;
}

/**
 * Pins the newest message to the bottom while pictures, fonts and the message
 * rows finish laying out. Real input that moves away stops the corrections.
 */
export function holdBottom(node: HTMLElement | null): boolean {
  if (!node) return false;
  let stopped = false;
  const pin = () => {
    if (!stopped) node.scrollTop = node.scrollHeight;
  };
  const timers: number[] = [];
  const stop = () => {
    stopped = true;
    node.removeEventListener('scroll', onFar);
    window.removeEventListener('wheel', stop);
    window.removeEventListener('touchstart', stop);
    window.removeEventListener('pointerdown', stop);
    window.removeEventListener('keydown', stop);
    for (const timer of timers) clearTimeout(timer);
  };
  const onFar = () => {
    if (node.scrollHeight - node.scrollTop - node.clientHeight > 4) stop();
  };
  pin();
  node.addEventListener('scroll', onFar, { passive: true });
  window.addEventListener('wheel', stop, { passive: true, once: true });
  window.addEventListener('touchstart', stop, { passive: true, once: true });
  window.addEventListener('pointerdown', stop, { passive: true, once: true });
  window.addEventListener('keydown', stop, { once: true });
  for (const delay of [40, 120, 300, 650, 1000, 1500]) {
    timers.push(window.setTimeout(pin, delay));
  }
  timers.push(window.setTimeout(stop, 1800));
  return true;
}

export function holdAnchor(node: HTMLElement | null, saved: SavedScroll): boolean {
  if (!applyAnchor(node, saved)) return false;
  let stopped = false;
  const timers: number[] = [];
  const stop = () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    window.removeEventListener('wheel', stop);
    window.removeEventListener('touchstart', stop);
    window.removeEventListener('pointerdown', stop);
    window.removeEventListener('keydown', stop);
  };
  window.addEventListener('wheel', stop, { passive: true, once: true });
  window.addEventListener('touchstart', stop, { passive: true, once: true });
  window.addEventListener('pointerdown', stop, { passive: true, once: true });
  window.addEventListener('keydown', stop, { once: true });
  for (const delay of [40, 120, 300, 650, 1000, 1500]) {
    timers.push(
      window.setTimeout(() => {
        if (!stopped) applyAnchor(node, saved);
      }, delay),
    );
  }
  timers.push(window.setTimeout(stop, 1800));
  return true;
}
