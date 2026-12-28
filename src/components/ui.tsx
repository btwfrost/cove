import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { PresenceStatus } from '../lib/types';
import { useDialogFocus } from '../lib/dialogFocus';

export function Logo({ size = 40, className = '' }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      className={className}
      role="img"
      aria-label="Cove"
    >
      <defs>
        <linearGradient id={`g-${id}`} x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--cove-icon-from, #ffd45c)" />
          <stop offset="0.5" stopColor="var(--cove-icon-mid, #ffb020)" />
          <stop offset="1" stopColor="var(--cove-icon-to, #ef730c)" />
        </linearGradient>
        <linearGradient id={`s-${id}`} x1="10" y1="6" x2="54" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.34" />
          <stop offset="0.46" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="13" fill={`url(#g-${id})`} />
      <path d="M14 3 H52 L22 61 H13 Q3 61 3 51 V13 Q3 3 13 3 Z" fill={`url(#s-${id})`} />
      <path d="M50 61 L61 50" stroke="var(--cove-icon-tick, #3ee6ff)" strokeWidth="0" />
      <rect
        x="2"
        y="2"
        width="60"
        height="60"
        rx="13"
        fill="none"
        stroke="var(--cove-icon-ink, #08111b)"
        strokeOpacity="0.55"
        strokeWidth="1.5"
      />
      <path d="M8.5 49.5 L49.5 8.5" stroke="#ffffff" strokeOpacity="0.16" strokeWidth="1.5" />
      <g fill="var(--cove-icon-ink, #08111b)" transform="translate(32 32) scale(0.072) translate(-256 -256)">
        <rect x="84" y="171" width="56" height="170" rx="18" />
        <rect x="180" y="131" width="56" height="250" rx="18" />
        <rect x="276" y="106" width="56" height="300" rx="18" />
        <rect x="372" y="151" width="56" height="210" rx="18" />
      </g>
      <path d="M12 12 H24" stroke="var(--cove-icon-tick, #3ee6ff)" strokeWidth="2.5" strokeLinecap="square" />
    </svg>
  );
}

const STATUS_COLOR: Record<PresenceStatus, string> = {
  online: 'bg-[#23a55a]',
  idle: 'bg-[#f0b232]',
  dnd: 'bg-[#f23f43]',
  invisible: 'bg-[#80848e]',
  offline: 'bg-[#80848e]',
};

export const STATUS_LABEL: Record<PresenceStatus, string> = {
  online: 'Online',
  idle: 'Away',
  dnd: 'Do not disturb',
  invisible: 'Invisible',
  offline: 'Offline',
};

export function StatusDot({
  status,
  size = 12,
  ring = true,
  muted = false,
}: {
  status: PresenceStatus;
  size?: number;
  ring?: boolean;
  /** A kept answer from a slow place: "last seen", not "online now". */
  muted?: boolean;
}) {
  return (
    <span
      className={`block rounded-full ${muted ? 'bg-ink-500' : STATUS_COLOR[status]} ${
        ring ? 'ring-[3px] ring-ink-850' : ''
      }`}
      style={{ width: size, height: size }}
      title={muted ? 'Last seen' : STATUS_LABEL[status]}
    />
  );
}

function initials(name: string) {
  const parts = name.trim().split(/[\s_.-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

export function Avatar({
  name,
  color,
  size = 40,
  status,
  speaking,
  rounded = 'full',
  src,
  muted = false,
}: {
  name: string;
  color: string;
  size?: number;
  status?: PresenceStatus;
  speaking?: boolean;
  rounded?: 'full' | 'squircle';
  /** Profile picture. When empty, or when the picture fails, initials show. */
  src?: string | null;
  /** Show a grey dot for a person known only from an old answer. */
  muted?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setFailed(false);
    setAttempt(0);
  }, [src]);

  useEffect(() => {
    const back = () => {
      setFailed(false);
      setAttempt(0);
    };
    window.addEventListener('online', back);
    return () => window.removeEventListener('online', back);
  }, []);

  const picture = src && !failed ? (attempt ? `${src}${src.includes('?') ? '&' : '?'}again=1` : src) : null;

  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      <span
        className={`flex h-full w-full items-center justify-center overflow-hidden font-semibold text-white ${
          rounded === 'full' ? 'rounded-full' : 'rounded-2xl'
        } ${
          speaking
            ? 'ring-2 ring-[#23a55a] ring-offset-2 ring-offset-ink-850'
            : ''
        }`}
        style={{
          background: `linear-gradient(145deg, ${color}, ${color}bb)`,
          fontSize: Math.max(11, size * 0.36),
        }}
      >
        {picture ? (
          <img
            src={picture}
            alt=""
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover"
            // One quiet retry: a picture can miss while a deploy restarts the
            // server or the phone changes network. A second miss shows the
            // initials, and the online event brings the picture back.
            onError={() => (attempt === 0 ? setAttempt(1) : setFailed(true))}
          />
        ) : (
          initials(name)
        )}
      </span>
      {status ? (
        <span className="absolute -bottom-0.5 -right-0.5">
          <StatusDot status={status} size={Math.max(9, size * 0.3)} muted={muted} />
        </span>
      ) : null}
    </span>
  );
}

/** Wide strip for a profile card. Falls back to a gradient of the accent colour. */
export function Banner({
  src,
  color,
  height = 96,
}: {
  src?: string | null;
  color: string;
  height?: number;
}) {
  const [failed, setFailed] = useState(false);
  const picture = src && !failed ? src : null;

  return (
    <div
      className="w-full overflow-hidden"
      style={{ height, background: `linear-gradient(120deg, ${color}, ${color}55)` }}
    >
      {picture ? (
        <img
          src={picture}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : null}
    </div>
  );
}

export function Button({
  children,
  variant = 'primary',
  className = '',
  ...props
}: {
  children: ReactNode;
  variant?: 'primary' | 'ghost' | 'danger' | 'subtle';
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const base =
    'inline-flex items-center justify-center gap-2 rounded-[3px] px-4 py-2.5 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-300/70 disabled:cursor-not-allowed disabled:opacity-50';
  const styles = {
    primary: 'bg-tide-400 text-white hover:bg-tide-500 active:bg-tide-600',
    ghost: 'text-[#b5bac1] hover:bg-ink-650 hover:text-white',
    danger: 'bg-[#da373c] text-white hover:bg-[#a12828]',
    subtle: 'bg-ink-650 text-white hover:bg-ink-600',
  }[variant];
  return (
    <button className={`${base} ${styles} ${className}`} {...props}>
      {children}
    </button>
  );
}

export function Field({
  label,
  hint,
  children,
  error,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  error?: string;
}) {
  return (
    <label className="block">
      <span className="mb-2 flex items-baseline justify-between text-xs font-bold uppercase tracking-[0.02em] text-[#b5bac1]">
        {label}
        {hint ? <span className="font-medium normal-case tracking-normal text-ink-400">{hint}</span> : null}
      </span>
      {children}
      {error ? <span className="mt-1 block text-xs text-rose-400">{error}</span> : null}
    </label>
  );
}

export const inputClass =
  'w-full rounded-[3px] border border-ink-900 bg-ink-900 px-3 py-2.5 text-[15px] text-[#dbdee1] placeholder:text-ink-500 transition focus:border-tide-400 focus:outline-none focus:ring-1 focus:ring-tide-400';

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  width = 'max-w-md',
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  width?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, {
    onEscape: onClose,
    initialFocus: () => {
      const root = ref.current;
      if (!root) return null;
      const field = root.querySelector<HTMLElement>(
        'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled])',
      );
      if (field) return field;
      return (
        [...root.querySelectorAll<HTMLElement>('button:not([disabled])')].find(
          (button) => button.getAttribute('aria-label') !== 'Close',
        ) ?? root
      );
    },
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-[2px] sm:items-center sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        tabIndex={-1}
        className={`max-h-[calc(100dvh-1rem)] w-full overflow-y-auto ${width} animate-pop-in rounded-t-lg border border-ink-900 bg-ink-800 p-6 shadow-panel sm:max-h-[calc(100dvh-3rem)] sm:rounded-md`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-2xl font-bold leading-8 text-white">{title}</h2>
            {subtitle ? <p className="mt-1 text-sm text-ink-400">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-ink-400 transition hover:bg-ink-650 hover:text-white"
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[#41434a] text-white">
        {icon}
      </div>
      <h3 className="text-xl font-bold text-white">{title}</h3>
      <p className="max-w-sm text-sm leading-relaxed text-ink-400">{body}</p>
      {action}
    </div>
  );
}
