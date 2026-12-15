import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';

export function IconButton({
  children,
  onClick,
  title,
  active,
  danger,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
}: {
  children: ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
  danger?: boolean;
  onPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerUp?: () => void;
  onPointerLeave?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
      title={title}
      aria-label={title}
      className={`rounded p-1.5 transition ${
        danger
          ? 'text-[#f23f43] hover:bg-[#da373c]/20 hover:text-white'
          : active
            ? 'bg-ink-650 text-white'
            : 'text-[#b5bac1] hover:bg-ink-750/60 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}
