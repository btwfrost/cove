import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BadgeCheck,
  Bookmark,
  Flag,
  Pencil,
  Pin,
  Reply,
  ShieldEllipsis,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import { api } from '../../lib/api';
import { openModal, setSavedLocal, toast, useApp } from '../../lib/store';
import {
  deleteDmMessage,
  deleteMessage,
  editDmMessage,
  editMessage,
  reactTo,
  replaceMessage,
} from '../../lib/chat';
import { fullStamp, timeOfDay } from '../../lib/time';
import { memberRoleColor } from '../../lib/roles';
import { useContextMenu, longPress } from '../contextMenu';
import { openProfile, userMenuEntries } from '../userActions';
import { MessageText } from '../../lib/text';
import type { GuildMember, Message, ReactionRole } from '../../lib/types';
import { Avatar } from '../ui';
import { AttachmentCard } from './attachmentCard';

const EMOJI = ['👍', '🔥', '😂', '❤️', '🎉', '👀', '🙌', '✅'];

/**
 * A message that is only an https link to a .gif plays in place. Nothing else
 * is loaded, and the address is checked before it is used.
 */
function gifLink(content: string): string | null {
  const text = content.trim();
  if (!/^https:\/\/\S+$/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!/\.gif$/i.test(url.pathname)) return null;
  if (/["'<>]/.test(url.href)) return null;
  return url.href;
}

export function MessageRow({
  message,
  member,
  grouped,
  isOwn,
  canDelete,
  canPin,
  reactionRoles = [],
  knownMentions,
  currentUserId,
  editing,
  onStartEdit,
  onStopEdit,
  onReply,
  onOpenThread,
}: {
  message: Message;
  member: GuildMember | null;
  onReply?: () => void;
  onOpenThread?: () => void;
  grouped: boolean;
  isOwn: boolean;
  canDelete: boolean;
  canPin?: boolean;
  reactionRoles?: ReactionRole[];
  /** Names that may light up in the text. Built once per channel. */
  knownMentions: Set<string>;
  currentUserId: string | null;
  editing: boolean;
  onStartEdit: () => void;
  onStopEdit: () => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [confirming, setConfirming] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) return;
    setDraft(message.content);
    const node = inputRef.current;
    if (node) {
      node.focus();
      node.setSelectionRange(node.value.length, node.value.length);
    }
  }, [editing, message.content]);

  const name = member?.displayName ?? 'Former member';
  const color = member?.avatarColor ?? '#64748b';
  const activeGuild = useApp(
    (state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null,
  );
  // A direct message has no server context, even when a server is still open
  // behind it. Its menu must not offer server moderation.
  const guild = message.dmId ? null : activeGuild;
  const roleColor = memberRoleColor(guild, member);

  const reactions = Object.entries(message.reactions ?? {});

  const saved = useApp((state) => Boolean(state.savedIds[message.id]));

  async function toggleSaved() {
    try {
      const dm = Boolean(message.dmId);
      if (saved) {
        if (dm) await api.unsaveDmMessage(message.id);
        else await api.unsaveMessage(message.id);
        setSavedLocal(message.id, false);
        toast('Removed from saved.', 'info');
      } else {
        if (dm) await api.saveDmMessage(message.id);
        else await api.saveMessage(message.id);
        setSavedLocal(message.id, true);
        toast('Saved. Find it under the bookmark in the header.', 'success');
      }
      window.dispatchEvent(new CustomEvent('cove:saved-changed'));
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the saved list.', 'error');
    }
  }

  async function togglePin() {
    try {
      if (message.pinned) {
        await api.unpinMessage(message.id);
        replaceMessage({ ...message, pinned: false });
        toast('Message unpinned.', 'success');
      } else {
        const result = await api.pinMessage(message.id);
        replaceMessage(result.message);
        toast('Message pinned.', 'success');
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not change the pin.', 'error');
    }
  }

  async function saveEdit() {
    const next = draft.trim();
    if (!next || next === message.content) {
      onStopEdit();
      return;
    }
    if (message.dmId) await editDmMessage(message.dmId, message.id, next);
    else await editMessage(message.id, next);
    onStopEdit();
  }

  function removeThis() {
    if (message.dmId) void deleteDmMessage(message.dmId, message.id);
    else void deleteMessage(message.channelId, message.id);
  }

  const menu = useContextMenu();
  const showProfile = () => {
    if (!menu.isOpen && member) openProfile(member, guild);
  };
  const personEntries = () =>
    member
      ? userMenuEntries({
          person: member,
          guild,
          currentUserId,
          messageText: message.content,
        })
      : [];

  function openPersonMenu(event: React.MouseEvent<HTMLElement>) {
    const target = event.target as HTMLElement;
    if (!member || editing || target.closest('textarea, input')) return;
    menu.openEvent(event, personEntries());
  }

  return (
    <div
      tabIndex={0}
      role="group"
      aria-label={`Message from ${name}`}
      onPointerDown={(event) => {
        // A phone has no hover: the first tap shows the message actions.
        if (event.pointerType !== 'mouse') event.currentTarget.focus({ preventScroll: true });
      }}
      onContextMenu={openPersonMenu}
      {...longPress((x, y) => {
        if (member && !editing) menu.openAt(x, y, personEntries());
      })}
      className={`group relative rounded-[4px] px-2 py-0.5 outline-none transition hover:bg-black/[0.06] focus-visible:bg-black/[0.06] ${
        grouped ? '' : 'mt-[17px]'
      } ${message.pending ? 'opacity-60' : ''}`}
    >
      <div className="flex gap-4">
        <div className="w-10 shrink-0">
          {grouped ? (
            <span className="mt-0.5 hidden select-none whitespace-nowrap text-right text-[11px] font-medium leading-[22px] text-ink-500 group-hover:block">
              {timeOfDay(message.createdAt).replace(/^0/, '')}
            </span>
          ) : member ? (
            <button
              type="button"
              onClick={showProfile}
              onContextMenu={openPersonMenu}
              aria-label={`Open ${name}'s profile`}
              className="rounded-full transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400"
            >
              <Avatar name={name} color={color} size={40} src={member.avatarUrl} />
            </button>
          ) : (
            <Avatar name={name} color={color} size={40} />
          )}
        </div>

        <div className="min-w-0 flex-1 pb-0.5">
          {grouped ? null : (
            <div className="flex flex-wrap items-baseline gap-2">
              {member ? (
                <button
                  type="button"
                  onClick={showProfile}
                  onContextMenu={openPersonMenu}
                  className="text-left text-[1rem] font-medium leading-[1.375rem] text-white transition hover:underline"
                  style={roleColor ? { color: roleColor } : undefined}
                >
                  {name}
                </button>
              ) : (
                <span
                  className="text-[1rem] font-medium leading-[1.375rem] text-white"
                  style={roleColor ? { color: roleColor } : undefined}
                >
                  {name}
                </span>
              )}
              {member?.isBot ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-tide-400 px-1 py-0.5 text-[10px] font-semibold uppercase leading-none text-white">
                  <BadgeCheck size={10} strokeWidth={2.5} /> BOT
                </span>
              ) : null}
              <span
                className="text-[12px] font-medium leading-[1.375rem] text-ink-500"
                title={fullStamp(message.createdAt)}
              >
                {fullStamp(message.createdAt)}
              </span>
              {message.pinned ? (
                <span className="text-tide-300" title="Pinned message">
                  <Pin size={11} />
                </span>
              ) : null}
              {saved ? (
                <span className="text-tide-300" title="Saved message">
                  <Bookmark size={11} fill="currentColor" />
                </span>
              ) : null}
            </div>
          )}

          {editing ? (
            <div className="mt-1">
              <textarea
                ref={inputRef}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void saveEdit();
                  }
                  if (event.key === 'Escape') onStopEdit();
                }}
                rows={3}
                className="w-full resize-none rounded-[4px] border border-ink-900 bg-ink-750 px-3 py-2 text-[15px] text-[#dbdee1] focus:outline-none focus:ring-1 focus:ring-tide-400"
              />
              <div className="mt-1 flex items-center gap-2 text-xs text-slate-500">
                <button
                  type="button"
                  onClick={() => void saveEdit()}
                  className="rounded-[3px] bg-tide-400 px-2 py-1 font-medium text-white hover:bg-tide-500"
                >
                  Save
                </button>
                <button type="button" onClick={onStopEdit} className="hover:text-slate-300">
                  Cancel
                </button>
                <span>Enter saves · Esc cancels</span>
              </div>
            </div>
          ) : (
            <div>
              {message.replyTo ? (
                <div className="mb-0.5 flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-[#b5bac1]">
                  <Reply size={12} className="shrink-0 -scale-x-100" />
                  <span className="shrink-0 font-medium text-[#dbdee1]">
                    {message.replyTo.authorName}
                  </span>
                  <span className="truncate">{message.replyTo.content}</span>
                </div>
              ) : null}
              {message.content && !gifLink(message.content) ? (
                <MessageText
                  content={message.content}
                  known={knownMentions}
                  guildId={guild?.id}
                />
              ) : null}
              {(() => {
                const files =
                  message.attachments && message.attachments.length
                    ? message.attachments
                    : message.mediaUrl
                      ? [
                          {
                            url: message.mediaUrl,
                            type: message.mediaType ?? ('image' as const),
                            name: message.mediaName,
                            size: message.mediaSize,
                          },
                        ]
                      : [];
                if (files.length === 0) return null;
                return (
                  <div className="mt-1.5 flex flex-col items-start gap-2">
                    {files.map((file, index) =>
                      file.type === 'video' ? (
                        <video
                          key={`${file.url}-${index}`}
                          src={file.url}
                          controls
                          playsInline
                          preload="metadata"
                          title={file.name || 'Video in the message'}
                          className="block max-h-[300px] w-full max-w-[400px] rounded-lg border border-ink-900 bg-black"
                        />
                      ) : file.type === 'image' ? (
                        <button
                          key={`${file.url}-${index}`}
                          type="button"
                          onClick={() => window.open(file.url, '_blank', 'noopener')}
                          title="Open the picture"
                          className="block max-w-[400px] overflow-hidden rounded-lg border border-ink-900 bg-ink-900"
                        >
                          <img
                            src={file.url}
                            alt={file.name || 'Picture in the message'}
                            loading="lazy"
                            className="max-h-[260px] w-auto max-w-full object-contain"
                          />
                        </button>
                      ) : (
                        <AttachmentCard key={`${file.url}-${index}`} attachment={file} />
                      ),
                    )}
                  </div>
                );
              })()}
              {!(message.attachments?.length ?? 0) && !message.mediaUrl && message.content ? (
                <GifInMessage content={message.content} />
              ) : null}
              {message.editedAt ? (
                <span className="ml-1.5 align-baseline text-[10px] text-ink-500">(edited)</span>
              ) : null}
              {reactionRoles.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {reactionRoles.map((entry) => (
                    <span
                      key={entry.emoji}
                      title={`React with ${entry.emoji} to get the ${entry.roleName} role`}
                      className="inline-flex items-center gap-1 rounded-md border border-tide-500/30 bg-tide-500/[0.07] px-1.5 py-0.5 text-[10px] text-tide-200"
                    >
                      <span>{entry.emoji}</span>
                      <span className="text-slate-500">gives</span>
                      <span className="font-semibold" style={{ color: entry.roleColor }}>
                        @{entry.roleName}
                      </span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          )}

          {message.replyCount && message.replyCount > 0 && onOpenThread ? (
            <button
              type="button"
              onClick={onOpenThread}
              className="mt-1 flex items-center gap-1.5 text-[13px] font-medium text-tide-300 transition hover:text-tide-200"
            >
              <Reply size={13} className="-scale-x-100" />
              {message.replyCount} {message.replyCount === 1 ? 'reply' : 'replies'}
            </button>
          ) : null}

          {reactions.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {reactions.map(([emoji, users]) => {
                const mine = Boolean(currentUserId && users.includes(currentUserId));
                return (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => void reactTo(message.id, emoji)}
                    title={`${users.length} ${users.length === 1 ? 'reaction' : 'reactions'}`}
                    className={`flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[13px] font-medium transition ${
                      mine
                        ? 'border-tide-400 bg-tide-500/20 text-tide-100'
                        : 'border-transparent bg-ink-750 text-[#b5bac1] hover:border-ink-600 hover:text-[#dbdee1]'
                    }`}
                  >
                    <span className="text-base leading-5">{emoji}</span>
                    <span className="text-xs font-semibold">{users.length}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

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
              menu.openAt(rect.left, rect.bottom + 4, personEntries());
            }}
          >
            <ShieldEllipsis size={14} />
          </ToolButton>
        ) : null}
        {!message.dmId && canPin && !editing && !message.pending ? (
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
            onClick={() => void toggleSaved()}
          >
            <Bookmark size={14} fill={saved ? 'currentColor' : 'none'} />
          </ToolButton>
        ) : null}
        {!message.dmId && canPin && !editing && !message.pending ? (
          <ToolButton
            title={message.pinned ? 'Unpin message' : 'Pin message'}
            onClick={() => void togglePin()}
          >
            <Pin size={14} />
          </ToolButton>
        ) : null}
        {!message.dmId && !editing && !message.pending && onReply ? (
          <ToolButton title="Reply" onClick={onReply}>
            <Reply size={14} />
          </ToolButton>
        ) : null}
        {isOwn && !editing ? (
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
                removeThis();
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
      {menu.element}
    </div>
  );
}

/** Shows a GIF when the whole message is an https .gif link. */
function GifInMessage({ content }: { content: string }) {
  const gif = gifLink(content);
  if (!gif) return null;
  return (
    <a
      href={gif}
      target="_blank"
      rel="noreferrer noopener"
      title="Open the GIF"
      className="mt-1.5 block w-fit max-w-[400px] overflow-hidden rounded-lg border border-ink-900 bg-ink-900"
    >
      <img
        src={gif}
        alt="GIF in the message"
        loading="lazy"
        // Some GIF hosts refuse a request that names the page it came from.
        referrerPolicy="no-referrer"
        onError={(event) => {
          // A dead link leaves the plain link above it, not a broken picture.
          event.currentTarget.parentElement?.remove();
        }}
        className="max-h-[260px] w-auto max-w-full object-contain"
      />
    </a>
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
