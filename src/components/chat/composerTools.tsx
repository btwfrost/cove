import { useEffect, useState } from 'react';
import { BarChart3, Clock, MoreHorizontal } from 'lucide-react';
import { openModal } from '../../lib/store';

type ToolVariant = 'toolbar' | 'menu';

function toolClass(variant: ToolVariant, active = false) {
  if (variant === 'menu') {
    return `flex w-full items-center gap-2 rounded-[4px] px-2 py-2 text-left text-[13px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
      active
        ? 'bg-ink-650 text-white'
        : 'text-[#b5bac1] hover:bg-ink-650 hover:text-white'
    }`;
  }
  return `mb-0.5 hidden h-8 w-8 shrink-0 items-center justify-center rounded p-1.5 transition hover:bg-ink-650 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 sm:flex ${
    active ? 'bg-ink-650 text-white' : 'text-ink-400'
  }`;
}

/** The schedule action shown in the desktop toolbar and in the phone menu. */
export function ScheduleTool({
  channelId,
  value,
  mediaCount,
  variant,
  onDone,
}: {
  channelId: string;
  value: string;
  mediaCount: number;
  variant: ToolVariant;
  onDone?: () => void;
}) {
  const disabled = !value.trim() || mediaCount > 0;
  return (
    <button
      type="button"
      onClick={() => {
        onDone?.();
        openModal({ kind: 'schedule', scope: 'channel', targetId: channelId, initial: value });
      }}
      disabled={disabled}
      title="Schedule message"
      aria-label="Schedule message"
      className={toolClass(variant)}
    >
      {variant === 'menu' ? <Clock size={16} /> : <Clock size={20} />}
      {variant === 'menu' ? 'Schedule message' : null}
    </button>
  );
}

/** The poll switch shown in the desktop toolbar and in the phone menu. */
export function PollTool({
  pollOpen,
  onToggle,
  variant,
  onDone,
}: {
  pollOpen: boolean;
  onToggle: () => void;
  variant: ToolVariant;
  onDone?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        onDone?.();
        onToggle();
      }}
      title="Create a poll"
      aria-label="Create a poll"
      aria-expanded={pollOpen}
      className={toolClass(variant, pollOpen)}
    >
      {variant === 'menu' ? <BarChart3 size={16} /> : <BarChart3 size={20} />}
      {variant === 'menu' ? 'Create a poll' : null}
    </button>
  );
}

/** On phones the secondary tools fold into one menu beside the message box. */
export function MobileToolsMenu({
  channelId,
  value,
  mediaCount,
  pollOpen,
  canPoll,
  onTogglePoll,
  onBeforeOpen,
}: {
  channelId: string;
  value: string;
  mediaCount: number;
  pollOpen: boolean;
  canPoll: boolean;
  onTogglePoll: () => void;
  onBeforeOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);

  // A channel switch starts with every menu closed, and Escape closes it too.
  useEffect(() => {
    setOpen(false);
  }, [channelId]);
  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="relative mb-0.5 shrink-0 sm:hidden">
      <button
        type="button"
        onClick={() => {
          if (!open) onBeforeOpen?.();
          setOpen((current) => !current);
        }}
        title="More message tools"
        aria-label="More message tools"
        aria-expanded={open}
        className={`flex h-8 w-8 items-center justify-center rounded p-1.5 transition hover:bg-ink-650 hover:text-white ${
          open ? 'bg-ink-650 text-white' : 'text-ink-400'
        }`}
      >
        <MoreHorizontal size={20} />
      </button>
      {open ? (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full right-0 z-30 mb-1 w-48 rounded-md border border-ink-900 bg-[#111214] p-1.5 shadow-panel">
            <ScheduleTool
              channelId={channelId}
              value={value}
              mediaCount={mediaCount}
              variant="menu"
              onDone={() => setOpen(false)}
            />
            {canPoll ? (
              <PollTool
                pollOpen={pollOpen}
                onToggle={onTogglePoll}
                variant="menu"
                onDone={() => setOpen(false)}
              />
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
