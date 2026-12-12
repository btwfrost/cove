import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

/**
 * One small menu for right-click and long-press. It is a plain div fixed at the
 * pointer, so it never moves the layout, and it is clamped into the viewport.
 * It has no dependency and uses the same colours as the rest of the app.
 */

export type MenuEntry =
  | {
      kind: 'item';
      label: string;
      icon?: ReactNode;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      run: () => void;
    }
  | { kind: 'separator' }
  | { kind: 'submenu'; label: string; icon?: ReactNode; entries: MenuEntry[] };

type MenuState = { x: number; y: number; entries: MenuEntry[] };

const MARGIN = 8;

function flatten(entries: MenuEntry[], openKeys: Set<string>, prefix = ''): string[] {
  const keys: string[] = [];
  entries.forEach((entry, index) => {
    const key = `${prefix}${index}`;
    if (entry.kind === 'item' && !entry.disabled) keys.push(key);
    if (entry.kind === 'submenu') {
      keys.push(key);
      if (openKeys.has(key)) keys.push(...flatten(entry.entries, openKeys, `${key}.`));
    }
  });
  return keys;
}

function MenuList({
  entries,
  onClose,
  onPick,
  nested = false,
  ready = true,
}: {
  entries: MenuEntry[];
  onClose: () => void;
  onPick: () => void;
  nested?: boolean;
  ready?: boolean;
}) {
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const keys = flatten(entries, openKeys);

  // The list is hidden until it has been measured, and a hidden node cannot
  // take focus. Focus it on the next change of `ready`, which is true once the
  // panel is visible, so keyboard users are not locked out.
  useEffect(() => {
    if (ready) listRef.current?.focus();
  }, [ready]);

  useEffect(() => {
    if (activeKey && !keys.includes(activeKey)) setActiveKey(keys[0] ?? null);
  }, [keys, activeKey]);

  function choose(key: string) {
    const walk = (list: MenuEntry[], prefix: string): void => {
      list.forEach((entry, index) => {
        const own = `${prefix}${index}`;
        if (own !== key) return;
        if (entry.kind === 'item' && !entry.disabled) {
          entry.run();
          onPick();
        }
        if (entry.kind === 'submenu') {
          setOpenKeys((current) => {
            const next = new Set(current);
            if (next.has(own)) next.delete(own);
            else next.add(own);
            return next;
          });
        }
      });
      list.forEach((entry, index) => {
        if (entry.kind === 'submenu') walk(entry.entries, `${prefix}${index}.`);
      });
    };
    walk(entries, '');
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (keys.length === 0) return;
    const at = activeKey ? keys.indexOf(activeKey) : -1;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveKey(keys[(at + 1 + keys.length) % keys.length]);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveKey(keys[(at - 1 + keys.length) % keys.length]);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setActiveKey(keys[0]);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setActiveKey(keys[keys.length - 1]);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (activeKey) choose(activeKey);
    }
  }

  return (
    <div
      ref={listRef}
      role="menu"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className={`min-w-[210px] outline-none ${nested ? '' : 'p-1.5'}`}
    >
      {entries.map((entry, index) => {
        const key = String(index);
        if (entry.kind === 'separator') {
          return <div key={key} className="my-1 h-px bg-ink-650" />;
        }
        const active = activeKey === key;
        if (entry.kind === 'submenu') {
          const open = openKeys.has(key);
          return (
            <div key={key}>
              <button
                type="button"
                role="menuitem"
                aria-expanded={open}
                onMouseEnter={() => setActiveKey(key)}
                onClick={() => choose(key)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition ${
                  active ? 'bg-ink-650 text-white' : 'text-slate-300 hover:bg-ink-650 hover:text-white'
                }`}
              >
                <span className="text-slate-500">{entry.icon}</span>
                <span className="flex-1">{entry.label}</span>
                <span className={`text-[10px] text-slate-500 transition ${open ? 'rotate-90' : ''}`}>
                  ▸
                </span>
              </button>
              {open ? (
                <div className="mb-1 ml-3 border-l border-ink-700 pl-1">
                  {entry.entries.map((child, childIndex) => (
                    <ChildItem
                      key={childIndex}
                      entry={child}
                      onPick={onPick}
                      onClose={onClose}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          );
        }
        return (
          <button
            key={key}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            onMouseEnter={() => setActiveKey(entry.disabled ? null : key)}
            onClick={() => choose(key)}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-40 ${
              entry.danger
                ? active
                  ? 'bg-rose-500/15 text-rose-200'
                  : 'text-rose-300 hover:bg-rose-500/10'
                : active
                  ? 'bg-ink-650 text-white'
                  : 'text-slate-300 hover:bg-ink-650 hover:text-white'
            }`}
          >
            <span className="text-slate-500">{entry.icon}</span>
            <span className="flex-1 truncate">{entry.label}</span>
            {entry.hint ? <span className="text-[10px] text-slate-500">{entry.hint}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** A submenu child is always a plain action, never another menu. */
function ChildItem({
  entry,
  onPick,
}: {
  entry: MenuEntry;
  onPick: () => void;
  onClose: () => void;
}) {
  if (entry.kind !== 'item') return null;
  return (
    <button
      type="button"
      role="menuitem"
      disabled={entry.disabled}
      onClick={() => {
        entry.run();
        onPick();
      }}
      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-slate-300 transition hover:bg-ink-650 hover:text-white disabled:opacity-40"
    >
      <span className="text-slate-500">{entry.icon}</span>
      <span className="flex-1 truncate">{entry.label}</span>
      {entry.hint ? <span className="text-[10px] text-slate-500">{entry.hint}</span> : null}
    </button>
  );
}

function Menu({
  x,
  y,
  entries,
  onClose,
}: {
  x: number;
  y: number;
  entries: MenuEntry[];
  onClose: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<{ left: number; top: number } | null>(null);

  // The menu is placed after it is measured: it flips left near the right edge,
  // flips up near the bottom edge, and always keeps a small margin. It is drawn
  // in a portal, because a `transform` on a parent makes `position: fixed`
  // follow that parent instead of the window.
  useLayoutEffect(() => {
    function place() {
      const box = boxRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const width = rect.width || 220;
      const height = rect.height;
      let left = x;
      if (left + width + MARGIN > window.innerWidth) left = x - width;
      left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, window.innerWidth - width - MARGIN));
      let top = y;
      if (top + height + MARGIN > window.innerHeight) top = y - height;
      top = Math.min(Math.max(MARGIN, top), Math.max(MARGIN, window.innerHeight - height - MARGIN));
      setSpot({ left, top });
    }
    place();
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(place);
    observer.observe(box);
    return () => observer.disconnect();
  }, [x, y, entries]);

  useEffect(() => {
    function outside(event: Event) {
      const target = event.target;
      // A synthetic event can point at the window, which is not a Node.
      if (!(target instanceof Node)) {
        onClose();
        return;
      }
      if (!boxRef.current?.contains(target)) onClose();
    }
    function onScroll(event: Event) {
      // The menu is allowed to scroll itself. Only a scroll in the page behind
      // it should dismiss the menu.
      const target = event.target;
      if (target instanceof Node && boxRef.current?.contains(target)) return;
      onClose();
    }
    window.addEventListener('mousedown', outside, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    window.addEventListener('blur', onScroll);
    return () => {
      window.removeEventListener('mousedown', outside, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('blur', onScroll);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={boxRef}
      role="presentation"
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      style={{
        left: spot?.left ?? x,
        top: spot?.top ?? y,
        maxHeight: `calc(100dvh - ${MARGIN * 2}px)`,
        visibility: spot ? 'visible' : 'hidden',
      }}
      className="fixed z-[80] animate-pop-in overflow-y-auto rounded-xl border border-ink-600 bg-ink-750 shadow-panel"
    >
      <MenuList
        entries={entries}
        onClose={onClose}
        onPick={onClose}
        ready={Boolean(spot)}
      />
    </div>,
    document.body,
  );
}

export function useContextMenu() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  // Where focus was before the menu opened, so Escape can put it back.
  const returnTo = useRef<HTMLElement | null>(null);
  const close = useCallback(() => {
    setMenu(null);
    const back = returnTo.current;
    returnTo.current = null;
    if (back && back.isConnected) back.focus({ preventScroll: true });
  }, []);
  const openAt = useCallback((x: number, y: number, entries: MenuEntry[]) => {
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMenu({ x, y, entries });
  }, []);

  /** For `onContextMenu` on any element. */
  const openEvent = useCallback(
    (event: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation?: () => void }, entries: MenuEntry[]) => {
      event.preventDefault();
      event.stopPropagation?.();
      returnTo.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setMenu({ x: event.clientX, y: event.clientY, entries });
    },
    [],
  );

  const element = menu ? (
    <Menu x={menu.x} y={menu.y} entries={menu.entries} onClose={close} />
  ) : null;

  return { openAt, openEvent, close, element, isOpen: Boolean(menu) };
}

type PressState = {
  timer: number | null;
  startX: number;
  startY: number;
  firedAt: number;
};

// The state belongs to the DOM node, not to the render. The menu that opens on
// a long press causes a re-render, and closure variables would be reset before
// the release, letting the click open a profile under the menu.
const pressStates = new WeakMap<Element, PressState>();

/**
 * Long-press for a touch screen. The menu opens after about half a second and
 * a move of more than 10px cancels it, so scrolling still scrolls and a shaky
 * thumb still counts as a press.
 */
export function longPress(openAt: (x: number, y: number) => void, delay = 520) {
  const stateFor = (element: Element): PressState => {
    let state = pressStates.get(element);
    if (!state) {
      state = { timer: null, startX: 0, startY: 0, firedAt: 0 };
      pressStates.set(element, state);
    }
    return state;
  };
  const cancel = (element: Element) => {
    const state = pressStates.get(element);
    if (!state || state.timer === null) return;
    window.clearTimeout(state.timer);
    state.timer = null;
  };
  return {
    onTouchStart: (event: React.TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      const state = stateFor(event.currentTarget);
      cancel(event.currentTarget);
      state.firedAt = 0;
      state.startX = touch.clientX;
      state.startY = touch.clientY;
      state.timer = window.setTimeout(() => {
        state.timer = null;
        state.firedAt = Date.now();
        openAt(touch.clientX, touch.clientY);
      }, delay);
    },
    onTouchEnd: (event: React.TouchEvent) => cancel(event.currentTarget),
    onTouchCancel: (event: React.TouchEvent) => cancel(event.currentTarget),
    onTouchMove: (event: React.TouchEvent) => {
      const state = pressStates.get(event.currentTarget);
      const touch = event.touches[0];
      if (!state || !touch) return;
      if (Math.hypot(touch.clientX - state.startX, touch.clientY - state.startY) > 10) {
        cancel(event.currentTarget);
      }
    },
    // A long touch still produces a click on release. Stop that click before
    // the row's own onClick can open the profile under the new menu.
    onClickCapture: (event: React.MouseEvent) => {
      const state = pressStates.get(event.currentTarget);
      if (!state || !state.firedAt || Date.now() - state.firedAt > 1200) return;
      state.firedAt = 0;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
