import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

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
}: {
  entries: MenuEntry[];
  onClose: () => void;
  onPick: () => void;
  nested?: boolean;
}) {
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const keys = flatten(entries, openKeys);

  useEffect(() => {
    listRef.current?.focus();
  }, []);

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
  const [spot, setSpot] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const { width, height } = box.getBoundingClientRect();
    const left =
      x + width + MARGIN > window.innerWidth ? Math.max(MARGIN, x - width) : x;
    const top = y + height + MARGIN > window.innerHeight ? Math.max(MARGIN, y - height) : y;
    setSpot({ left, top });
  }, [x, y]);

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
    function onScroll() {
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

  return (
    <div
      ref={boxRef}
      role="presentation"
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      style={{ left: spot.left, top: spot.top }}
      className="fixed z-[80] animate-pop-in overflow-hidden rounded-xl border border-ink-600 bg-ink-750 shadow-panel"
    >
      <MenuList entries={entries} onClose={onClose} onPick={onClose} />
    </div>
  );
}

export function useContextMenu() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const close = useCallback(() => setMenu(null), []);
  const openAt = useCallback((x: number, y: number, entries: MenuEntry[]) => {
    setMenu({ x, y, entries });
  }, []);

  /** For `onContextMenu` on any element. */
  const openEvent = useCallback(
    (event: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation?: () => void }, entries: MenuEntry[]) => {
      event.preventDefault();
      event.stopPropagation?.();
      setMenu({ x: event.clientX, y: event.clientY, entries });
    },
    [],
  );

  const element = menu ? (
    <Menu x={menu.x} y={menu.y} entries={menu.entries} onClose={close} />
  ) : null;

  return { openAt, openEvent, close, element, isOpen: Boolean(menu) };
}

/**
 * Long-press for a touch screen. The menu opens after about half a second and
 * a move cancels it, so scrolling still scrolls.
 */
export function longPress(openAt: (x: number, y: number) => void, delay = 520) {
  let timer: number | null = null;
  const cancel = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };
  return {
    onTouchStart: (event: React.TouchEvent) => {
      const touch = event.touches[0];
      cancel();
      timer = window.setTimeout(() => openAt(touch.clientX, touch.clientY), delay);
    },
    onTouchEnd: cancel,
    onTouchCancel: cancel,
    onTouchMove: cancel,
  };
}
