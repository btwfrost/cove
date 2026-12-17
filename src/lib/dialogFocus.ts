import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (node) =>
      node.getAttribute('aria-hidden') !== 'true' &&
      !node.hasAttribute('hidden') &&
      (node.offsetWidth > 0 || node.offsetHeight > 0 || node.getClientRects().length > 0),
  );
}

// Open dialogs in mount order. Only the top one handles Escape and Tab, so a
// dialog opened above another (a preview over a side panel) closes alone.
let nextDialogId = 1;
const dialogStack: number[] = [];

type DialogFocusOptions = {
  onEscape?: () => void;
  initialFocus?: () => HTMLElement | null;
  /** Overrides the stored focus target, for a dialog opened from a menu that unmounts. */
  returnFocus?: () => HTMLElement | null;
};

/**
 * Keeps keyboard focus inside an open dialog, closes it on Escape, and puts
 * focus back on the control that opened it when the dialog unmounts. Callbacks
 * are read from refs, so a parent render does not steal focus again.
 */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  { onEscape, initialFocus, returnFocus }: DialogFocusOptions = {},
) {
  const idRef = useRef(0);
  if (idRef.current === 0) idRef.current = nextDialogId++;
  const escapeRef = useRef(onEscape);
  const initialRef = useRef(initialFocus);
  const returnRef = useRef(returnFocus);
  escapeRef.current = onEscape;
  initialRef.current = initialFocus;
  returnRef.current = returnFocus;

  useEffect(() => {
    const active = document.activeElement;
    const previous = active instanceof HTMLElement && active !== document.body ? active : null;
    return () => {
      const requested = returnRef.current?.();
      if (requested?.isConnected) {
        requested.focus();
        return;
      }
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const id = idRef.current;
    let cleanup = () => {};
    const attach = () => {
      const root = ref.current;
      if (!root) return false;
      dialogStack.push(id);
      const isTop = () => dialogStack[dialogStack.length - 1] === id;
      const onKey = (event: KeyboardEvent) => {
        if (!isTop()) return;
        if (event.key === 'Escape' && escapeRef.current) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          escapeRef.current();
          return;
        }
        if (event.key !== 'Tab') return;
        const items = focusableIn(root);
        if (items.length === 0) {
          event.preventDefault();
          root.focus();
          return;
        }
        const current = document.activeElement;
        const inside = current instanceof Node && root.contains(current);
        if (event.shiftKey) {
          if (!inside || current === items[0]) {
            event.preventDefault();
            items[items.length - 1].focus();
          }
        } else if (!inside || current === items[items.length - 1]) {
          event.preventDefault();
          items[0].focus();
        }
      };
      const onFocusIn = (event: FocusEvent) => {
        if (!isTop()) return;
        if (event.target instanceof Node && !root.contains(event.target)) {
          const items = focusableIn(root);
          (items[0] ?? root).focus();
        }
      };
      window.addEventListener('keydown', onKey, true);
      document.addEventListener('focusin', onFocusIn, true);
      cleanup = () => {
        window.removeEventListener('keydown', onKey, true);
        document.removeEventListener('focusin', onFocusIn, true);
        const index = dialogStack.lastIndexOf(id);
        if (index !== -1) dialogStack.splice(index, 1);
      };
      const start = initialRef.current
        ? initialRef.current()
        : (focusableIn(root)[0] ?? root);
      (start?.isConnected ? start : root).focus();
      return true;
    };
    let observer: MutationObserver | null = null;
    if (!attach()) {
      // The dialog root can appear after async data loads. Wait for the node
      // instead of returning with no trap and no Escape key.
      observer = new MutationObserver(() => {
        if (attach()) {
          observer?.disconnect();
          observer = null;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    return () => {
      observer?.disconnect();
      cleanup();
    };
  }, [ref]);
}
