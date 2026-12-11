import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  Hash,
  Headphones,
  Mic,
  MicOff,
  Pencil,
  Flag,
  PhoneOff,
  Send,
  SmilePlus,
  Trash2,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { api } from '../lib/api';
import { channelById, guildById, openModal, store, useApp } from '../lib/store';
import {
  deleteDmMessage,
  deleteMessage,
  editDmMessage,
  editMessage,
  loadMessages,
  loadOlder,
  markRead,
  reactTo,
  sendMessage,
} from '../lib/chat';
import { joinVoice, leaveVoice } from '../lib/socket';
import { setDeafened, setMuted } from '../lib/voice';
import { dayLabel, fullStamp, timeOfDay } from '../lib/time';
import { memberRoleColor } from '../lib/roles';
import { MessageText } from '../lib/text';
import type { GuildMember, Message } from '../lib/types';
import { Avatar, EmptyState, Logo, StatusDot } from './ui';

const EMOJI = ['👍', '🔥', '😂', '❤️', '🎉', '👀', '🙌', '✅'];
const NO_MESSAGES: Message[] = [];
const NO_MEMBERS: GuildMember[] = [];
const NO_OCCUPANTS: { userId: string; muted: boolean; deafened: boolean }[] = [];
const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];

export function ChatView() {
  const channel = useApp((state) => channelById(state, state.activeChannelId)?.channel ?? null);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const guildId = useApp((state) => state.activeGuildId);

  useEffect(() => {
    if (channel && channel.type === 'text') {
      void loadMessages(channel.id);
      markRead(channel.id);
    }
  }, [channel]);

  if (!channel || !guildId) {
    return (
      <div className="flex h-full items-center justify-center">
        <EmptyState
          icon={<Logo size={28} />}
          title="Nothing open yet"
          body="Choose a channel on the left, or make a server to start your own place."
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink-700/80 px-3 sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back to channels"
        >
          <ArrowLeft size={18} />
        </button>
        {channel.type === 'voice' ? (
          <Volume2 size={17} className="text-slate-400" />
        ) : (
          <Hash size={17} className="text-slate-400" />
        )}
        <h1 className="truncate text-[0.95rem] font-semibold text-white">{channel.name}</h1>
        {channel.topic ? (
          <>
            <span className="hidden h-4 w-px bg-ink-600 sm:block" />
            <p className="hidden min-w-0 truncate text-xs text-slate-500 sm:block">{channel.topic}</p>
          </>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() =>
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
            }
            className="hidden rounded-lg px-2 py-1.5 text-xs text-slate-500 transition hover:bg-ink-700 hover:text-slate-200 sm:block"
          >
            Search <kbd className="ml-1 rounded border border-ink-600 px-1 text-[10px]">Ctrl K</kbd>
          </button>
          {guild ? (
            <button
              type="button"
              onClick={() => openModal({ kind: 'invite' })}
              className="rounded-lg p-2 text-slate-400 transition hover:bg-ink-700 hover:text-white"
              title="Invite people"
            >
              <UserPlus size={17} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => store.set({ mobile: 'members' })}
            className="rounded-lg p-2 text-slate-400 transition hover:bg-ink-700 hover:text-white xl:hidden"
            title="Members"
          >
            <Users size={17} />
          </button>
        </div>
      </header>

      {channel.type === 'voice' ? (
        <VoiceStage channelId={channel.id} name={channel.name} topic={channel.topic} />
      ) : (
        <>
          <MessageList channelId={channel.id} />
          <Composer channelId={channel.id} channelName={channel.name} />
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- messages */

function MessageList({ channelId }: { channelId: string }) {
  const messages = useApp((state) => state.messages[channelId] ?? NO_MESSAGES);
  const hasMore = useApp((state) => state.hasMore[channelId] ?? false);
  const members = useApp((state) => guildById(state, state.activeGuildId)?.members ?? NO_MEMBERS);
  const role = useApp((state) => guildById(state, state.activeGuildId)?.role ?? 'member');
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const presence = useApp((state) => state.presence);

  const [editingId, setEditingId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);

  useLayoutEffect(() => {
    stick.current = true;
    setEditingId(null);
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [channelId]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && stick.current) node.scrollTop = node.scrollHeight;
  }, [messages]);

  function onScroll() {
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    stick.current = distance < 120;
    setShowJump(distance > 420);
    if (node.scrollTop < 60 && hasMore) {
      const previous = node.scrollHeight;
      void loadOlder(channelId).then(() => {
        requestAnimationFrame(() => {
          const target = scrollRef.current;
          if (!target) return;
          target.scrollTop += target.scrollHeight - previous;
        });
      });
    }
  }

  const canModerate = role === 'owner' || role === 'admin';

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="h-full overflow-y-auto overflow-x-hidden px-3 pb-4 pt-4 sm:px-5"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-ink-700 text-tide-300">
              <Hash size={22} />
            </div>
            <p className="font-display text-lg font-semibold text-white">This is the start.</p>
            <p className="max-w-xs text-sm text-slate-500">
              Say hello, share a link, or open a voice room and talk.
            </p>
          </div>
        ) : (
          messages.map((message, index) => {
            const previous = messages[index - 1];
            const newDay = !previous || !sameDay(previous.createdAt, message.createdAt);
            const grouped =
              Boolean(previous) &&
              !newDay &&
              previous.authorId === message.authorId &&
              message.createdAt - previous.createdAt < 5 * 60_000;
            const member = members.find((entry) => entry.id === message.authorId) ?? null;
            const isOwn = currentUserId === message.authorId;

            return (
              <div key={message.id}>
                {newDay ? (
                  <div className="my-4 flex items-center gap-3">
                    <div className="h-px flex-1 bg-ink-700" />
                    <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      {dayLabel(message.createdAt)}
                    </span>
                    <div className="h-px flex-1 bg-ink-700" />
                  </div>
                ) : null}
                <MessageRow
                  message={message}
                  member={member}
                  grouped={grouped}
                  isOwn={isOwn}
                  canDelete={isOwn || canModerate}
                  presences={presence}
                  currentUserId={currentUserId}
                  editing={editingId === message.id}
                  onStartEdit={() => setEditingId(message.id)}
                  onStopEdit={() => setEditingId(null)}
                />
              </div>
            );
          })
        )}
      </div>

      {showJump ? (
        <button
          type="button"
          onClick={() => {
            const node = scrollRef.current;
            if (node) node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
          }}
          className="absolute bottom-4 right-4 rounded-full border border-ink-600 bg-ink-750/95 px-3 py-1.5 text-xs font-medium text-slate-200 shadow-panel backdrop-blur hover:bg-ink-700"
        >
          Jump to now
        </button>
      ) : null}
    </div>
  );
}

export function sameDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

export function MessageRow({
  message,
  member,
  grouped,
  isOwn,
  canDelete,
  presences,
  currentUserId,
  editing,
  onStartEdit,
  onStopEdit,
}: {
  message: Message;
  member: GuildMember | null;
  grouped: boolean;
  isOwn: boolean;
  canDelete: boolean;
  presences: Record<string, string>;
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
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const roleColor = memberRoleColor(guild, member);
  const offline = (presences[message.authorId] ?? 'offline') === 'offline';
  const reactions = Object.entries(message.reactions ?? {});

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

  return (
    <div
      className={`group relative rounded-lg px-2 py-0.5 transition hover:bg-ink-750/60 ${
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
              <MessageText content={message.content} />
              {message.editedAt ? (
                <span className="ml-1.5 text-[10px] text-slate-600">(edited)</span>
              ) : null}
            </div>
          )}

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

      <div className="absolute -top-3 right-2 hidden items-center gap-0.5 rounded-lg border border-ink-600 bg-ink-750 p-0.5 shadow-panel group-hover:flex">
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
            title={confirming ? 'Click again to delete' : 'Delete'}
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
            <Trash2 size={14} />
          </ToolButton>
        ) : null}
      </div>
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

/* ------------------------------------------------------------- composer */

function Composer({ channelId, channelName }: { channelId: string; channelName: string }) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const typingAt = useRef(0);

  useEffect(() => {
    setValue('');
    textareaRef.current?.focus();
  }, [channelId]);

  function autoGrow() {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }

  async function submit() {
    const content = value.trim();
    if (!content || sending) return;
    setSending(true);
    setValue('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    await sendMessage(channelId, content);
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div className="shrink-0 px-3 pb-4 pt-1 sm:px-5">
      <TypingIndicator channelId={channelId} />
      <div className="flex items-end gap-2 rounded-2xl border border-ink-650 bg-ink-750/80 px-3 py-2 transition focus-within:border-tide-500/40">
        <textarea
          ref={textareaRef}
          value={value}
          rows={1}
          onChange={(event) => {
            setValue(event.target.value);
            autoGrow();
            const time = Date.now();
            if (time - typingAt.current > 3500) {
              typingAt.current = time;
              void api.typing(channelId).catch(() => undefined);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={`Message #${channelName}`}
          maxLength={4000}
          className="max-h-[200px] min-h-[26px] flex-1 resize-none bg-transparent py-1 text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!value.trim() || sending}
          className="mb-0.5 rounded-xl p-2 text-ink-900 transition disabled:cursor-not-allowed disabled:bg-ink-600 disabled:text-slate-500"
          style={{ background: 'var(--accent)' }}
          title="Send"
        >
          <Send size={16} />
        </button>
      </div>
      <div className="mt-1 flex justify-between px-1 text-[10px] text-slate-600">
        <span>Enter sends · Shift + Enter adds a line</span>
        {value.length > 3600 ? <span>{value.length} / 4000</span> : null}
      </div>
    </div>
  );
}

function TypingIndicator({ channelId }: { channelId: string }) {
  const typers = useApp((state) => state.typing[channelId] ?? NO_TYPERS);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 1500);
    return () => window.clearInterval(timer);
  }, []);

  const active = typers.filter((entry) => entry.until > Date.now());
  if (!active.length) return <div className="h-5" data-tick={tick} />;
  const names = active.map((entry) => entry.displayName);
  const label =
    names.length === 1
      ? `${names[0]} is typing`
      : names.length === 2
        ? `${names[0]} and ${names[1]} are typing`
        : `${names.length} people are typing`;

  return (
    <div className="flex h-5 items-center gap-1.5 px-1 text-[11px] text-slate-400">
      <span className="flex gap-0.5">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="h-1 w-1 animate-bounce rounded-full bg-tide-400"
            style={{ animationDelay: `${dot * 120}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  );
}

/* ---------------------------------------------------------- voice stage */

function VoiceStage({
  channelId,
  name,
  topic,
}: {
  channelId: string;
  name: string;
  topic: string;
}) {
  const occupants = useApp((state) => state.voiceRooms[channelId] ?? NO_OCCUPANTS);
  const members = useApp((state) => guildById(state, state.activeGuildId)?.members ?? NO_MEMBERS);
  const connected = useApp((state) => state.voice.channelId === channelId);
  const connecting = useApp((state) => state.voice.connecting);
  const voice = useApp((state) => state.voice);
  const own = useApp((state) => state.user);
  const [busy, setBusy] = useState(false);

  const people = occupants
    .map((occupant) => ({
      occupant,
      member: members.find((entry) => entry.id === occupant.userId) ?? null,
    }))
    .filter((entry) => entry.member !== null);

  async function toggle() {
    if (busy) return;
    if (connected) {
      leaveVoice();
      return;
    }
    setBusy(true);
    await joinVoice(channelId);
    setBusy(false);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 overflow-y-auto px-5 py-8">
      <div className="w-full max-w-2xl rounded-3xl border border-ink-700 bg-ink-850/80 p-6 sm:p-8">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-tide-500/10 text-tide-300">
            <Volume2 size={22} />
          </div>
          <div className="min-w-0">
            <h2 className="truncate font-display text-xl font-semibold text-white">{name}</h2>
            <p className="text-xs text-slate-500">
              {topic || 'Peer voice · up to 8 people · no per-minute cost'}
            </p>
          </div>
        </div>

        <div className="mt-6 min-h-[150px] rounded-2xl border border-ink-700/70 bg-ink-900/50 p-4">
          {people.length === 0 ? (
            <div className="flex h-[120px] flex-col items-center justify-center gap-2 text-center">
              <Volume2 size={22} className="text-slate-600" />
              <p className="text-sm text-slate-500">
                The room is quiet. Be the first to drop in.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {people.map(({ occupant, member }) => (
                <div
                  key={occupant.userId}
                  className={`flex flex-col items-center gap-2 rounded-xl border p-3 transition ${
                    voice.speaking[occupant.userId]
                      ? 'border-tide-500/60 bg-tide-500/[0.06]'
                      : 'border-ink-700/60 bg-ink-800/40'
                  }`}
                >
                  <Avatar
                    name={member!.displayName}
                    color={member!.avatarColor}
                    size={48}
                    src={member!.avatarUrl}
                    speaking={Boolean(voice.speaking[occupant.userId])}
                  />
                  <span className="max-w-full truncate text-xs font-medium text-slate-200">
                    {member!.displayName}
                    {occupant.userId === own?.id ? ' (you)' : ''}
                  </span>
                  <span className="flex items-center gap-1 text-[10px] text-slate-500">
                    {occupant.deafened ? (
                      <>
                        <VolumeX size={11} /> deafened
                      </>
                    ) : occupant.muted ? (
                      <>
                        <MicOff size={11} /> muted
                      </>
                    ) : voice.speaking[occupant.userId] ? (
                      'speaking'
                    ) : (
                      'listening'
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {connected ? (
            <>
              <button
                type="button"
                onClick={() => setMuted(!voice.muted)}
                className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition ${
                  voice.muted || voice.deafened
                    ? 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : 'bg-ink-700 text-slate-200 hover:bg-ink-600'
                }`}
              >
                {voice.muted || voice.deafened ? <MicOff size={16} /> : <Mic size={16} />}
                {voice.muted ? 'Unmute' : 'Mute'}
              </button>
              <button
                type="button"
                onClick={() => setDeafened(!voice.deafened)}
                className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition ${
                  voice.deafened
                    ? 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : 'bg-ink-700 text-slate-200 hover:bg-ink-600'
                }`}
              >
                {voice.deafened ? <VolumeX size={16} /> : <Headphones size={16} />}
                {voice.deafened ? 'Undeafen' : 'Deafen'}
              </button>
              <button
                type="button"
                onClick={() => leaveVoice()}
                className="flex items-center gap-2 rounded-xl bg-rose-500/90 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-rose-500"
              >
                <PhoneOff size={16} />
                Leave
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void toggle()}
              disabled={busy || connecting}
              className="flex items-center gap-2 rounded-xl bg-tide-400 px-5 py-2.5 text-sm font-semibold text-ink-900 transition hover:bg-tide-300 disabled:opacity-60"
            >
              {busy || connecting ? 'Opening mic…' : 'Join voice'}
            </button>
          )}
        </div>

        {voice.error ? (
          <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-center text-xs text-rose-200">
            {voice.error}
          </p>
        ) : null}
      </div>

      <p className="flex items-center gap-1.5 text-[11px] text-slate-600">
        <StatusDot status="online" ring={false} size={6} />
        Audio goes straight between browsers. Nothing is recorded.
      </p>
    </div>
  );
}
