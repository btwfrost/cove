import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  holdAnchor,
  holdBottom,
  readScroll,
  saveScroll,
  savedAtBottom,
  type SavedScroll,
  type ScrollHold,
} from './scrollMemory';

type ScrollRestoreOptions = {
  /** Storage key and conversation key: `channel:<id>` or `dm:<id>`. */
  id: string;
  hasMessages: boolean;
  messages: readonly unknown[];
  /** Loads one older page and prepends it. */
  loadOlder: () => Promise<unknown>;
  canLoadOlder: () => boolean;
  /** Runs when the conversation changes, before the saved place is read. */
  onReset?: () => void;
  /** Reports how far the reader is from the newest message after a scroll. */
  onDistance?: (distance: number) => void;
};

/**
 * One scroll memory for a channel or direct message: restore the saved place,
 * keep it through late pictures, load older pages for a saved anchor, and save
 * the place when the reader scrolls or leaves the page.
 */
export function useScrollRestore({
  id,
  hasMessages,
  messages,
  loadOlder,
  canLoadOlder,
  onReset,
  onDistance,
}: ScrollRestoreOptions) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Distance from the bottom before this render. This survives a missed
  // scroll event, so a new picture does not pull a reader away from old text.
  const lastDistance = useRef(0);
  const restored = useRef(false);
  const restoring = useRef(false);
  const holdRef = useRef<ScrollHold | null>(null);
  const savedRef = useRef<SavedScroll | null>(null);
  const olderRun = useRef<Promise<boolean> | null>(null);
  const loadingOlder = useRef(false);

  function stopHold() {
    const hold = holdRef.current;
    holdRef.current = null;
    hold?.stop();
  }

  function makeHold(
    create: (onEnd: () => void) => ScrollHold | null,
  ): ScrollHold | null {
    let hold: ScrollHold | null = null;
    hold = create(() => {
      if (holdRef.current === hold) holdRef.current = null;
    });
    return hold;
  }

  // One older-page request at a time. A restore and a scroll to the top can
  // ask together; two answers would prepend the same page twice.
  function loadOlderOnce(): Promise<boolean> {
    if (olderRun.current) return olderRun.current;
    if (!canLoadOlder()) return Promise.resolve(false);
    loadingOlder.current = true;
    let request: Promise<unknown>;
    try {
      request = Promise.resolve(loadOlder());
    } catch {
      request = Promise.resolve(false);
    }
    const run = request
      .then((result) => (typeof result === 'boolean' ? result : true))
      .catch(() => false)
      .finally(() => {
        loadingOlder.current = false;
        if (olderRun.current === run) olderRun.current = null;
      });
    olderRun.current = run;
    return run;
  }

  useLayoutEffect(() => {
    stopHold();
    restored.current = false;
    onReset?.();
    olderRun.current = null;
    loadingOlder.current = false;
    const saved = readScroll(id);
    savedRef.current = saved;
    stick.current = !saved || savedAtBottom(saved);
    // Keep the next message effect from pulling a restored reader to the end.
    lastDistance.current = saved && !savedAtBottom(saved) ? Math.max(saved.bottom, 500) : 0;
    restoring.current = Boolean(saved);
    if (!saved) {
      const node = scrollRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useLayoutEffect(() => {
    if (restored.current || !hasMessages) return;
    const saved = savedRef.current;
    const node = scrollRef.current;
    if (!node) {
      restored.current = true;
      restoring.current = false;
      return () => stopHold();
    }
    if (!saved) {
      restored.current = true;
      restoring.current = false;
      node.scrollTop = node.scrollHeight;
      stopHold();
      holdRef.current = makeHold((onEnd) => holdBottom(node, onEnd));
      return () => stopHold();
    }

    let cancelled = false;
    const finish = (hold: ScrollHold | null) => {
      if (cancelled) {
        hold?.stop();
        return;
      }
      const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
      stick.current = bottom < 120;
      lastDistance.current = bottom;
      restored.current = true;
      restoring.current = false;
      stopHold();
      holdRef.current = hold;
    };
    const applySaved = () => {
      if (savedAtBottom(saved)) {
        stick.current = true;
        finish(makeHold((onEnd) => holdBottom(node, onEnd)));
        return true;
      }
      const hold = makeHold((onEnd) => holdAnchor(node, saved, onEnd));
      if (hold) {
        finish(hold);
        return true;
      }
      return false;
    };

    void (async () => {
      if (applySaved()) return;
      // The saved message can be older than the newest page. Keep the list at
      // the saved distance while that page arrives, so the first paint is not
      // the top of the chat; then walk back until the message is in the DOM.
      node.scrollTop = Math.min(saved.top, Math.max(0, node.scrollHeight - node.clientHeight));
      let pages = 0;
      while (!cancelled && pages < 12) {
        if (!canLoadOlder()) break;
        const height = node.scrollHeight;
        await loadOlderOnce();
        pages += 1;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (cancelled) return;
        if (applySaved()) return;
        if (node.scrollHeight === height) break;
      }
      if (cancelled) return;
      // The message was deleted or is too far back. Keep the old pixel position
      // clamped to what is loaded, rather than silently jumping to the bottom.
      if (savedAtBottom(saved)) {
        stick.current = true;
        finish(makeHold((onEnd) => holdBottom(node, onEnd)));
      } else {
        node.scrollTop = Math.min(saved.top, Math.max(0, node.scrollHeight - node.clientHeight));
        finish(null);
      }
    })();

    return () => {
      cancelled = true;
      stopHold();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, hasMessages]);

  // A safety net for a cancelled or slow restore: if the saved message is in
  // the list but the view is still elsewhere, put it back once the layout has
  // settled. Any real input cancels this, so it never fights the reader.
  useEffect(() => {
    const saved = savedRef.current;
    if (!saved?.anchorId || savedAtBottom(saved)) return;
    let stopped = false;
    let tries = 0;
    const stop = () => {
      stopped = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchstart', stop);
      window.removeEventListener('pointerdown', stop);
      window.removeEventListener('keydown', stop);
    };
    const tick = () => {
      if (stopped) return;
      if (restored.current) {
        stop();
        return;
      }
      const node = scrollRef.current;
      if (!node) return;
      const hold = makeHold((onEnd) => holdAnchor(node, saved, onEnd));
      if (hold) {
        const bottom = node.scrollHeight - node.scrollTop - node.clientHeight;
        stick.current = bottom < 120;
        lastDistance.current = bottom;
        restored.current = true;
        restoring.current = false;
        stopHold();
        holdRef.current = hold;
        stop();
      } else if (++tries > 14) {
        stop();
      }
    };
    window.addEventListener('wheel', stop, { passive: true, once: true });
    window.addEventListener('touchstart', stop, { passive: true, once: true });
    window.addEventListener('pointerdown', stop, { passive: true, once: true });
    window.addEventListener('keydown', stop, { once: true });
    const first = window.setTimeout(tick, 300);
    const timer = window.setInterval(tick, 350);
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    const onLeave = () => saveScroll(id, scrollRef.current);
    window.addEventListener('beforeunload', onLeave);
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onLeave);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
      window.removeEventListener('pagehide', onLeave);
      document.removeEventListener('visibilitychange', onLeave);
    };
  }, [id]);

  useLayoutEffect(() => {
    if (restoring.current || holdRef.current || loadingOlder.current) return;
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const wasAtBottom = stick.current && (distance < 120 || lastDistance.current < 120);
    stick.current = wasAtBottom;
    if (wasAtBottom) node.scrollTop = node.scrollHeight;
  }, [messages]);

  // A picture or GIF grows after the first scroll. If the reader is at the
  // bottom, keep them there instead of hiding the new picture below the fold.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const keepBottom = () => {
      if (stick.current && !holdRef.current) node.scrollTop = node.scrollHeight;
    };
    node.addEventListener('load', keepBottom, true);
    node.addEventListener('loadedmetadata', keepBottom, true);
    const observer = new ResizeObserver(keepBottom);
    for (const child of Array.from(node.children)) observer.observe(child);
    return () => {
      node.removeEventListener('load', keepBottom, true);
      node.removeEventListener('loadedmetadata', keepBottom, true);
      observer.disconnect();
    };
  }, [id, messages.length]);

  function handleScroll() {
    if (restoring.current) return;
    if (holdRef.current) {
      if (holdRef.current.isCurrent()) return;
      stopHold();
    }
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    stick.current = distance < 120;
    lastDistance.current = distance;
    onDistance?.(distance);
    saveScroll(id, node);
    if (node.scrollTop < 60 && canLoadOlder() && !loadingOlder.current) {
      const previous = node.scrollHeight;
      void loadOlderOnce().then(() => {
        requestAnimationFrame(() => {
          const target = scrollRef.current;
          if (!target) return;
          target.scrollTop += target.scrollHeight - previous;
        });
      });
    }
  }

  const beforeRender = scrollRef.current;
  if (beforeRender && !restoring.current && !holdRef.current) {
    lastDistance.current =
      beforeRender.scrollHeight - beforeRender.scrollTop - beforeRender.clientHeight;
  }

  return { scrollRef, stick, stopHold, loadOlderOnce, handleScroll };
}
