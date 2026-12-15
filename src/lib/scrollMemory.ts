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

const RELEASE_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

export type ScrollHold = {
  /** True until the reader scrolls, presses a key or the component stops it. */
  isActive: () => boolean;
  /** True while the scroll box is still at the position this hold last set. */
  isCurrent: () => boolean;
  stop: () => void;
};

/**
 * Keeps a scroll position while pictures, fonts and rows finish laying out,
 * even when a slow picture arrives long after the first paint. Any real input
 * or a scroll from code that moves away releases the hold at once. The browser
 * scroll anchor is off during the hold, so only this code moves the list.
 */
function holdPosition(
  node: HTMLElement | null,
  apply: () => void,
  onEnd?: () => void,
): ScrollHold | null {
  if (!node) return null;
  const box: HTMLElement = node;
  let stopped = false;
  let expectedTop: number | null = null;
  const previousAnchor = box.style.overflowAnchor;
  box.style.overflowAnchor = 'none';

  const observer = new ResizeObserver(() => run());
  const watched = new Set<Element>();

  function watch(element: Element) {
    if (watched.has(element)) return;
    watched.add(element);
    observer.observe(element);
  }

  for (const child of Array.from(box.children)) watch(child);
  observer.observe(box);

  const mutations = new MutationObserver((records) => {
    let changed = false;
    for (const record of records) {
      for (const added of Array.from(record.addedNodes)) {
        if (!(added instanceof Element)) continue;
        watch(added);
        changed = true;
      }
      for (const removed of Array.from(record.removedNodes)) {
        if (!(removed instanceof Element)) continue;
        if (watched.delete(removed)) observer.unobserve(removed);
        changed = true;
      }
    }
    if (changed) run();
  });
  mutations.observe(box, { childList: true });

  const mediaLoad = () => run();
  box.addEventListener('load', mediaLoad, true);
  box.addEventListener('loadedmetadata', mediaLoad, true);
  box.addEventListener('transitionend', mediaLoad, true);

  // A scroll that does not land on the position this hold set came from the
  // reader or from other code, so the hold must stop fighting it.
  const onScroll = () => {
    if (stopped) return;
    if (expectedTop !== null && Math.abs(box.scrollTop - expectedTop) <= 1.5) return;
    stop();
  };
  box.addEventListener('scroll', onScroll, { passive: true });

  const onInput = () => stop();
  for (const type of RELEASE_EVENTS) {
    window.addEventListener(type, onInput, { passive: true, once: true });
  }

  function run() {
    if (stopped) return;
    apply();
    expectedTop = box.scrollTop;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    mutations.disconnect();
    watched.clear();
    box.removeEventListener('load', mediaLoad, true);
    box.removeEventListener('loadedmetadata', mediaLoad, true);
    box.removeEventListener('transitionend', mediaLoad, true);
    box.removeEventListener('scroll', onScroll);
    for (const type of RELEASE_EVENTS) window.removeEventListener(type, onInput);
    box.style.overflowAnchor = previousAnchor;
    onEnd?.();
  }

  run();
  return {
    isActive: () => !stopped,
    isCurrent: () =>
      !stopped && expectedTop !== null && Math.abs(box.scrollTop - expectedTop) <= 1.5,
    stop,
  };
}

/**
 * Pins the newest message to the bottom while pictures, fonts and the message
 * rows finish laying out. Real input that moves away stops the corrections.
 */
export function holdBottom(
  node: HTMLElement | null,
  onEnd?: () => void,
): ScrollHold | null {
  if (!node) return null;
  return holdPosition(
    node,
    () => {
      node.scrollTop = node.scrollHeight;
    },
    onEnd,
  );
}

export function holdAnchor(
  node: HTMLElement | null,
  saved: SavedScroll,
  onEnd?: () => void,
): ScrollHold | null {
  if (!node || !applyAnchor(node, saved)) return null;
  return holdPosition(
    node,
    () => {
      applyAnchor(node, saved);
    },
    onEnd,
  );
}
