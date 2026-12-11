import type { ReactNode } from 'react';

export function IconButton({
  children,
  onClick,
  title,
  active,
  danger,
}: {
  children: ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`rounded-lg p-1.5 transition ${
        danger
          ? 'text-rose-300 hover:bg-rose-500/15'
          : active
            ? 'bg-tide-500/20 text-tide-200'
            : 'text-slate-400 hover:bg-ink-700 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}
