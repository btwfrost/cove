import { useEffect, useRef, useState } from 'react';
import { BadgeCheck, Bookmark, Forward, Pin, Reply } from 'lucide-react';
import { api } from '../../lib/api';
import { setSavedLocal, toast, useApp } from '../../lib/store';
import {
  deleteDmMessage,
  deleteMessage,
  editDmMessage,
  editMessage,
  replaceMessage,
} from '../../lib/chat';
import { fullStamp, messageStamp, timeOfDay } from '../../lib/time';
import { memberRoleColor } from '../../lib/roles';
import { useContextMenu, longPress } from '../contextMenu';
import { openProfile, userMenuEntries } from '../userActions';
import { MessageText } from '../../lib/text';
import { gifLink } from '../../lib/gifLink';
import type { GuildMember, Message, ReactionRole } from '../../lib/types';
import { Avatar } from '../ui';
import { PollCard } from './pollCard';
import { GifInMessage, MessageAttachments } from './messageAttachments';
import { MessageReactions, ReactionRoleBadges } from './messageReactions';
import { MessageEmbeds } from './messageEmbeds';
import { MessageComponents } from './messageComponents';
import { MessageToolbar } from './messageToolbar';
import { LinkPreviewCard } from './linkPreview';
import { firstLink } from '../../lib/linkPreview';

export function MessageRow({
  message,
  member,
  grouped,
  isOwn,
  canDelete,
  canPin,
  canManageRoles,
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
  canManageRoles?: boolean;
  reactionRoles?: ReactionRole[];
  /** Names that may light up in the text. Built once per channel. */
  knownMentions: Set<string>;
  currentUserId: string | null;
  editing: boolean;
  onStartEdit: () => void;
  onStopEdit: () => void;
}) {
  const [draft, setDraft] = useState(message.content);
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

  const webhook = message.webhook ?? null;
  const name = webhook?.name ?? member?.displayName ?? 'Former member';
  const color = webhook ? '#5865f2' : member?.avatarColor ?? '#64748b';
  const avatarSrc = webhook ? webhook.avatarUrl : member?.avatarUrl;
  const activeGuild = useApp(
    (state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null,
  );
  // A direct message has no server context, even when a server is still open
  // behind it. Its menu must not offer server moderation.
  const guild = message.dmId ? null : activeGuild;
  const roleColor = webhook ? '#38bdf8' : memberRoleColor(guild, member);
  const previewUrl = message.poll ? null : firstLink(message.content);
  const showPreview = Boolean(previewUrl) && !message.pending && !gifLink(message.content);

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
    try {
      if (message.dmId) await editDmMessage(message.dmId, message.id, next);
      else await editMessage(message.id, next);
      onStopEdit();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the edit.', 'error');
    }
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
      data-message-row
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
          ) : member && !webhook ? (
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
            <Avatar name={name} color={color} size={40} src={avatarSrc} />
          )}
        </div>

        <div className="min-w-0 flex-1 pb-0.5">
          {grouped ? null : (
            <div className="flex flex-wrap items-baseline gap-2">
              {member && !webhook ? (
                <button
                  type="button"
                  data-author
                  onClick={showProfile}
                  onContextMenu={openPersonMenu}
                  className="text-left text-[1rem] font-medium leading-[1.375rem] text-white transition hover:underline"
                  style={roleColor ? { color: roleColor } : undefined}
                >
                  {name}
                </button>
              ) : (
                <span
                  data-author
                  className="text-[1rem] font-medium leading-[1.375rem] text-white"
                  style={roleColor ? { color: roleColor } : undefined}
                >
                  {name}
                </span>
              )}
              {member?.isBot && !webhook ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-tide-400 px-1 py-0.5 text-[10px] font-semibold uppercase leading-none text-white">
                  <BadgeCheck size={10} strokeWidth={2.5} /> BOT
                </span>
              ) : null}
              {webhook ? (
                <span className="rounded bg-ink-600 px-1 py-0.5 text-[10px] font-semibold uppercase leading-none text-[#dbdee1]">
                  WEBHOOK
                </span>
              ) : null}
              <span
                className="text-[12px] font-medium leading-[1.375rem] text-ink-500"
                title={fullStamp(message.createdAt)}
              >
                {messageStamp(message.createdAt)}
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
              {grouped && message.pinned ? (
                <span
                  className="mr-1.5 inline-flex align-middle text-tide-300"
                  title="Pinned message"
                >
                  <Pin size={11} />
                </span>
              ) : null}
              {message.forwardedFrom ? (
                <div className="mb-0.5 flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-[#b5bac1]">
                  <Forward size={12} className="shrink-0" />
                  <span className="truncate">
                    Forwarded from{' '}
                    <span className="font-medium text-[#dbdee1]">
                      #{message.forwardedFrom.channelName}
                    </span>
                    {message.forwardedFrom.guildName
                      ? ` in ${message.forwardedFrom.guildName}`
                      : ''}
                  </span>
                </div>
              ) : null}
              {message.replyTo ? (
                <div className="mb-0.5 flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-[#b5bac1]">
                  <Reply size={12} className="shrink-0 -scale-x-100" />
                  <span className="shrink-0 font-medium text-[#dbdee1]">
                    {message.replyTo.authorName}
                  </span>
                  <span className="truncate">{message.replyTo.content}</span>
                </div>
              ) : null}
              {message.content && !gifLink(message.content) && !message.poll ? (
                <MessageText
                  content={message.content}
                  known={knownMentions}
                  guildId={guild?.id}
                />
              ) : null}
              <MessageEmbeds embeds={message.embeds} />
              {message.components?.length ? (
                <MessageComponents messageId={message.id} components={message.components} />
              ) : null}
              <MessageAttachments message={message} />
              {!(message.attachments?.length ?? 0) && !message.mediaUrl && message.content && !message.poll ? (
                <GifInMessage content={message.content} />
              ) : null}
              {showPreview && previewUrl ? <LinkPreviewCard url={previewUrl} /> : null}
              {message.poll ? <PollCard message={message} /> : null}
              {message.editedAt ? (
                <span className="ml-1.5 align-baseline text-[10px] text-ink-500">(edited)</span>
              ) : null}
              <ReactionRoleBadges roles={reactionRoles} />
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

          <MessageReactions message={message} currentUserId={currentUserId} />
        </div>
      </div>

      <MessageToolbar
        message={message}
        member={member}
        editing={editing}
        isOwn={isOwn}
        canPin={canPin}
        canManageRoles={canManageRoles}
        canDelete={canDelete}
        saved={saved}
        onToggleSaved={() => void toggleSaved()}
        onTogglePin={() => void togglePin()}
        onOpenUserActions={(x, y) => menu.openAt(x, y, personEntries())}
        onReply={onReply}
        onStartEdit={onStartEdit}
        onDelete={removeThis}
      />
      {menu.element}
    </div>
  );
}
