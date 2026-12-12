import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Clock, Flag, Gavel, Pencil, Pin, Reply, ShieldEllipsis, SmilePlus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { openModal, toast, useApp } from '../../lib/store';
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
import { TIMEOUT_CHOICES } from '../guildSettings/shared';
import { MessageText } from '../../lib/text';
import type { GuildMember, Message } from '../../lib/types';
import { Avatar } from '../ui';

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
  presences,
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
  presences: Record<string, string>;
  currentUserId: string | null;
  editing: boolean;
  onStartEdit: () => void;
  onStopEdit: () => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modOpen, setModOpen] = useState(false);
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
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const roleColor = memberRoleColor(guild, member);
  const myMember = guild?.members.find((person) => person.id === currentUserId);
  const myPermissions = myMember?.permissions ?? [];
  const canModerateTarget = Boolean(
    guild &&
      member &&
      member.id !== currentUserId &&
      member.role !== 'owner' &&
      (guild.role === 'owner' || member.role === 'member') &&
      (guild.role === 'owner' ||
        guild.role === 'admin' ||
        myPermissions.includes('timeoutMembers') ||
        myPermissions.includes('kickMembers') ||
        myPermissions.includes('banMembers')),
  );
  const canTimeout = Boolean(
    canModerateTarget &&
      (guild?.role === 'owner' ||
        guild?.role === 'admin' ||
        myPermissions.includes('timeoutMembers')),
  );
  const canKick = Boolean(
    canModerateTarget &&
      (guild?.role === 'owner' || guild?.role === 'admin' || myPermissions.includes('kickMembers')),
  );
  const canBan = Boolean(
    canModerateTarget &&
      (guild?.role === 'owner' || guild?.role === 'admin' || myPermissions.includes('banMembers')),
  );
  const timedOut = (member?.timeoutUntil ?? 0) > Date.now();

  // A direct message has no guild, so its people are the only names that can
  // light up. A made-up @name stays plain in both places.
  const dmPeer = useApp((state) =>
    state.activeGuildId
      ? null
      : (state.dms.find((entry) => entry.dm.id === state.activeDmId)?.dm.peer ?? null),
  );

  // Only these names may light up in the text. A made-up @name stays plain.
  const knownMentions = useMemo(() => {
    const names = new Set<string>();
    for (const role of guild?.roles ?? []) names.add(role.name.toLowerCase());
    for (const person of guild?.members ?? []) {
      names.add(person.displayName.toLowerCase());
      if (person.username) names.add(person.username.toLowerCase());
    }
    if (dmPeer) {
      names.add(dmPeer.displayName.toLowerCase());
      names.add(dmPeer.username.toLowerCase());
    }
    return names;
  }, [guild, dmPeer]);
  const offline = (presences[message.authorId] ?? 'offline') === 'offline';
  const reactions = Object.entries(message.reactions ?? {});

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

  async function timeoutMember(minutes: number) {
    if (!guild || !member) return;
    setModOpen(false);
    try {
      await api.timeoutMember(guild.id, member.id, minutes, 'From chat');
      toast(
        minutes === 0
          ? `${member.displayName} can speak again.`
          : `${member.displayName} is timed out.`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not time them out.', 'error');
    }
  }

  async function kickMember() {
    if (!guild || !member) return;
    setModOpen(false);
    if (!window.confirm(`Remove ${member.displayName} from ${guild.name}?`)) return;
    try {
      await api.kickMember(guild.id, member.id);
      toast(`${member.displayName} was removed from the server.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not remove that member.', 'error');
    }
  }

  async function banMember() {
    if (!guild || !member) return;
    setModOpen(false);
    if (!window.confirm(`Ban ${member.displayName} from ${guild.name}? They cannot join again.`)) {
      return;
    }
    const reason = window.prompt('Why? This is optional and goes in the ban list.', '');
    if (reason === null) return;
    try {
      await api.banMember(guild.id, member.id, reason);
      toast(`${member.displayName} is banned.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not ban them.', 'error');
    }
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
      className={`group relative rounded-lg px-2 py-0.5 outline-none transition hover:bg-ink-750/60 focus-visible:bg-ink-750/60 ${
        grouped ? '' : 'mt-3'
      } ${message.pending ? 'opacity-60' : ''}`}
    >
      <div className="flex gap-3">
        <div className="w-9 shrink-0">
          {grouped ? (
            <span className="mt-1 hidden select-none text-[10px] text-slate-600 group-hover:block">
              {timeOfDay(message.createdAt)}
            </span>
          ) : (
            <Avatar name={name} color={color} size={36} src={member?.avatarUrl} />
          )}
        </div>

        <div className="min-w-0 flex-1 pb-0.5">
          {grouped ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="text-[0.9rem] font-semibold text-slate-100"
                style={roleColor ? { color: roleColor } : undefined}
              >
                {name}
              </span>
              {isOwn ? (
                <span className="rounded bg-ink-650 px-1 py-[1px] text-[9px] font-bold uppercase tracking-wide text-slate-400">
                  you
                </span>
              ) : null}
              {offline ? (
                <span className="text-[9px] uppercase tracking-wide text-slate-600">away</span>
              ) : null}
              <span className="text-[10px] text-slate-500" title={fullStamp(message.createdAt)}>
                {fullStamp(message.createdAt)}
              </span>
              {message.pinned ? (
                <span className="text-tide-300" title="Pinned message">
                  <Pin size={11} />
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
                className="w-full resize-none rounded-lg border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-slate-100 focus:border-tide-500/60 focus:outline-none"
              />
              <div className="mt-1 flex items-center gap-2 text-xs text-slate-500">
                <button
                  type="button"
                  onClick={() => void saveEdit()}
                  className="rounded-md bg-tide-400 px-2 py-1 font-semibold text-ink-900 hover:bg-tide-300"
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
            <div className={grouped ? 'mt-0' : 'mt-0.5'}>
              {message.replyTo ? (
                <div className="mb-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-slate-500">
                  <Reply size={11} className="shrink-0" />
                  <span className="shrink-0 font-medium text-slate-400">
                    {message.replyTo.authorName}
                  </span>
                  <span className="truncate">{message.replyTo.content}</span>
                </div>
              ) : null}
              {message.content && !gifLink(message.content) ? (
                <MessageText content={message.content} known={knownMentions} />
              ) : null}
              {message.mediaUrl && message.mediaType === 'video' ? (
                <video
                  src={message.mediaUrl}
                  controls
                  playsInline
                  preload="metadata"
                  title="Video in the message"
                  className="mt-1.5 block max-h-[260px] w-full max-w-[360px] rounded-xl border border-ink-700 bg-black"
                />
              ) : null}
              {message.mediaUrl && message.mediaType !== 'video' ? (
                <button
                  type="button"
                  onClick={() => window.open(message.mediaUrl ?? '', '_blank', 'noopener')}
                  title="Open the picture"
                  className="mt-1.5 block max-w-[320px] overflow-hidden rounded-xl border border-ink-700 bg-ink-900"
                >
                  <img
                    src={message.mediaUrl}
                    alt="Picture in the message"
                    loading="lazy"
                    className="max-h-[260px] w-auto max-w-full object-contain"
                  />
                </button>
              ) : null}
              {!message.mediaUrl && message.content ? <GifInMessage content={message.content} /> : null}
              {message.editedAt ? (
                <span className="ml-1.5 text-[10px] text-slate-600">(edited)</span>
              ) : null}
            </div>
          )}

          {message.replyCount && message.replyCount > 0 && onOpenThread ? (
            <button
              type="button"
              onClick={onOpenThread}
              className="mt-1 flex items-center gap-1 text-[11px] font-medium text-tide-300 transition hover:text-tide-200"
            >
              <Reply size={11} />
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
                    className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition ${
                      mine
                        ? 'border-tide-500/50 bg-tide-500/15 text-tide-200'
                        : 'border-ink-600 bg-ink-750 text-slate-300 hover:border-ink-500'
                    }`}
                  >
                    <span>{emoji}</span>
                    <span className="font-semibold">{users.length}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      <div
        className={`absolute -top-3 right-2 ${
          modOpen || pickerOpen ? 'flex' : 'hidden group-hover:flex group-focus-within:flex'
        } items-center gap-0.5 rounded-lg border border-ink-600 bg-ink-750 p-0.5 shadow-panel`}
      >
        {message.dmId ? null : (
        <div className="relative">
          <ToolButton title="Add a reaction" onClick={() => setPickerOpen((open) => !open)}>
            <SmilePlus size={14} />
          </ToolButton>
          {pickerOpen ? (
            <>
              <div className="fixed inset-0 z-20" onClick={() => setPickerOpen(false)} />
              <div className="absolute right-0 top-8 z-30 flex animate-pop-in gap-1 rounded-xl border border-ink-600 bg-ink-800 p-1.5 shadow-panel">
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
        {!message.dmId && canModerateTarget && !editing && !message.pending ? (
          <div className="relative">
            <ToolButton title="Timeout, kick or ban" onClick={() => setModOpen((open) => !open)}>
              <ShieldEllipsis size={14} />
            </ToolButton>
            {modOpen ? (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setModOpen(false)} />
                <div className="absolute right-0 top-8 z-30 w-52 animate-pop-in rounded-xl border border-ink-600 bg-ink-800 p-1.5 text-xs shadow-panel">
                  {canTimeout ? (
                    <>
                      <p className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                        <Clock size={11} /> Timeout
                      </p>
                      {TIMEOUT_CHOICES.map((choice) => (
                        <button
                          key={choice.minutes}
                          type="button"
                          onClick={() => void timeoutMember(choice.minutes)}
                          className="block w-full rounded-lg px-2 py-1.5 text-left text-slate-300 transition hover:bg-ink-650 hover:text-white"
                        >
                          {choice.label}
                        </button>
                      ))}
                      {timedOut ? (
                        <button
                          type="button"
                          onClick={() => void timeoutMember(0)}
                          className="block w-full rounded-lg px-2 py-1.5 text-left text-amber-200 transition hover:bg-ink-650"
                        >
                          Clear timeout
                        </button>
                      ) : null}
                    </>
                  ) : null}
                  {(canKick || canBan) && canTimeout ? <div className="my-1 h-px bg-ink-700" /> : null}
                  {canKick ? (
                    <button
                      type="button"
                      onClick={() => void kickMember()}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-300 transition hover:bg-rose-500/10"
                    >
                      <Gavel size={12} /> Kick from server
                    </button>
                  ) : null}
                  {canBan ? (
                    <button
                      type="button"
                      onClick={() => void banMember()}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-300 transition hover:bg-rose-500/10"
                    >
                      <Gavel size={12} /> Ban from server
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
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
      className="mt-1.5 block w-fit max-w-[320px] overflow-hidden rounded-xl border border-ink-700 bg-ink-900"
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
  onClick: () => void;
  title: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`rounded-md p-1.5 transition ${
        danger
          ? 'bg-rose-500/20 text-rose-300'
          : 'text-slate-400 hover:bg-ink-650 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}
