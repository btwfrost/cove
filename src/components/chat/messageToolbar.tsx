import { useState, type ReactNode } from 'react';
import {
  BadgeCheck,
  Bookmark,
  Flag,
  Forward,
  Pencil,
  Pin,
  Reply,
  ShieldEllipsis,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import { openModal } from '../../lib/store';
import { reactTo } from '../../lib/chat';
import type { GuildMember, Message } from '../../lib/types';

const EMOJI = ['👍', '🔥', '😂', '❤️', '🎉', '👀', '🙌', '✅'];

/** Hover/touch actions for a message: reactions, saved, pin, reply, edit, report and delete. */
export function MessageToolbar({
  message,
  member,
  editing,
  isOwn,
  canPin,
  canManageRoles,
  canDelete,
  saved,
  onToggleSaved,
  onTogglePin,
  onOpenUserActions,
  onReply,
  onStartEdit,
  onDelete,
}: {
  message: Message;
  member: GuildMember | null;
  editing: boolean;
  isOwn: boolean;
  canPin?: boolean;
  canManageRoles?: boolean;
  canDelete: boolean;
  saved: boolean;
  onToggleSaved: () => void;
  onTogglePin: () => void;
  onOpenUserActions: (x: number, y: number) => void;
  onReply?: () => void;
  onStartEdit: () => void;
  onDelete: () => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);

  return (
    <div
      className={`absolute -top-4 right-4 ${
        pickerOpen ? 'flex' : 'hidden group-hover:flex group-focus-within:flex'
      } items-center gap-0.5 rounded-lg border border-ink-900 bg-ink-800 p-0.5 shadow-panel`}
    >
      {message.dmId ? null : (
        <div className="relative">
          <ToolButton title="Add a reaction" onClick={() => setPickerOpen((open) => !open)}>
            <SmilePlus size={14} />
          </ToolButton>
          {pickerOpen ? (
            <>
              <div className="fixed inset-0 z-20" onClick={() => setPickerOpen(false)} />
              <div className="absolute right-0 top-8 z-30 flex animate-pop-in gap-1 rounded-md border border-ink-900 bg-ink-800 p-1.5 shadow-panel">
                {EMOJI.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => {
                      setPickerOpen(false);
                      void reactTo(message.id, emoji);
                    }}
                    className="rounded-lg px-1.5 py-1 text-base transition hover:bg-ink-650"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </div>
      )}
      {member && !editing && !message.pending ? (
        <ToolButton
          title="User actions"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenUserActions(rect.left, rect.bottom + 4);
          }}
        >
          <ShieldEllipsis size={14} />
        </ToolButton>
      ) : null}
      {!message.dmId && canManageRoles && !editing && !message.pending ? (
        <ToolButton
          title="Reaction role"
          onClick={() =>
            openModal({
              kind: 'reaction-role',
              messageId: message.id,
              channelId: message.channelId,
            })
          }
        >
          <BadgeCheck size={14} />
        </ToolButton>
      ) : null}
      {!editing && !message.pending ? (
        <ToolButton
          title={saved ? 'Remove from saved' : 'Save message'}
          onClick={onToggleSaved}
        >
          <Bookmark size={14} fill={saved ? 'currentColor' : 'none'} />
        </ToolButton>
      ) : null}
      {!message.dmId && canPin && !editing && !message.pending ? (
        <ToolButton
          title={message.pinned ? 'Unpin message' : 'Pin message'}
          onClick={onTogglePin}
        >
          <Pin size={14} />
        </ToolButton>
      ) : null}
      {!message.dmId && !editing && !message.pending && onReply ? (
        <ToolButton title="Reply" onClick={onReply}>
          <Reply size={14} />
        </ToolButton>
      ) : null}
      {!message.dmId && !editing && !message.pending ? (
        <ToolButton
          title="Forward"
          onClick={() => openModal({ kind: 'forward', messageId: message.id })}
        >
          <Forward size={14} />
        </ToolButton>
      ) : null}
      {isOwn && !editing && !message.poll ? (
        <ToolButton title="Edit" onClick={onStartEdit}>
          <Pencil size={14} />
        </ToolButton>
      ) : null}
      {!isOwn && !editing && !message.pending ? (
        <ToolButton
          title="Report"
          onClick={() =>
            openModal({
              kind: 'report',
              target: message.dmId
                ? { dmMessageId: message.id, label: 'this message' }
                : { messageId: message.id, label: 'this message' },
            })
          }
        >
          <Flag size={14} />
        </ToolButton>
      ) : null}
      {canDelete && !editing ? (
        <ToolButton
          title={confirming ? 'Click again to delete this message' : 'Delete message'}
          onClick={() => {
            if (confirming) {
              onDelete();
              setConfirming(false);
            } else {
              setConfirming(true);
              window.setTimeout(() => setConfirming(false), 2600);
            }
          }}
          danger={confirming}
        >
          {confirming ? (
            <span className="px-0.5 text-[10px] font-semibold leading-none">Delete?</span>
          ) : (
            <Trash2 size={14} />
          )}
        </ToolButton>
      ) : null}
    </div>
  );
}

function ToolButton({
  children,
  onClick,
  title,
  danger,
}: {
  children: ReactNode;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  title: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`rounded p-1.5 transition ${
        danger
          ? 'bg-rose-500/20 text-rose-300'
          : 'text-ink-400 hover:bg-ink-650 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}
