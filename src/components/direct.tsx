import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowLeft,
  Check,
  Flag,
  ImagePlus,
  MessageSquarePlus,
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneOff,
  Search,
  Send,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  dismissDmCall,
  dmById,
  openDms,
  openFriends,
  openModal,
  refreshDms,
  refreshFriends,
  setActiveDm,
  store,
  toast,
  useApp,
} from '../lib/store';
import { joinVoice, leaveVoice } from '../lib/socket';
import {
  isScreenSharing,
  screenShares,
  screensVersion,
  setMuted,
  startScreenShare,
  stopScreenShare,
  subscribeScreens,
} from '../lib/voice';
import {
  loadDmMessages,
  markDmRead,
  sendDmMessage,
} from '../lib/chat';
import { dayLabel, fullStamp } from '../lib/time';
import type { GuildMember, Message, SearchUser, User } from '../lib/types';
import { Avatar, Banner, Button, EmptyState, Field, inputClass, Modal, StatusDot } from './ui';
import { MessageRow, sameDay } from './chat';
import { UserPanel } from './panels';

const NO_MESSAGES: Message[] = [];

/* ------------------------------------------------------------------ helpers */

export async function startDm(userId: string) {
  try {
    const { dm } = await api.openDm(userId);
    store.set((state) => ({
      dms: state.dms.some((entry) => entry.dm.id === dm.id)
        ? state.dms
        : [{ dm, unread: 0 }, ...state.dms],
    }));
    setActiveDm(dm.id);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not open that conversation.', 'error');
  }
}

function asMember(user: User): GuildMember {
  return { ...user, role: 'member' };
}

/* -------------------------------------------------------------- dm sidebar */

export function DmSidebar() {
  const dms = useApp((state) => state.dms);
  const activeDmId = useApp((state) => state.activeDmId);
  const view = useApp((state) => state.view);
  const incoming = useApp((state) => state.friends?.incoming.length ?? 0);
  const presence = useApp((state) => state.presence);
  const dmCalls = useApp((state) => state.dmCalls);

  useEffect(() => {
    if (!store.get().dms.length) void refreshDms();
  }, []);

  return (
    <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-ink-800 bg-ink-850">
      <div className="flex items-center justify-between gap-2 border-b border-ink-800 px-4 py-3.5">
        <span className="font-display text-[0.95rem] font-semibold text-white">Direct messages</span>
        <button
          type="button"
          onClick={() => store.set({ modal: { kind: 'new-dm' } })}
          className="rounded-lg p-1 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          title="New message"
        >
          <MessageSquarePlus size={17} />
        </button>
      </div>

      <div className="px-2 pt-2">
        <button
          type="button"
          onClick={openFriends}
          className={`flex w-full items-center gap-2 rounded-lg px-2 py-[7px] text-left text-sm transition ${
            view === 'friends'
              ? 'bg-ink-700 text-white'
              : 'text-slate-300 hover:bg-ink-800/70 hover:text-white'
          }`}
        >
          <Users size={16} className="shrink-0 text-slate-400" />
          <span className="min-w-0 flex-1 truncate">Friends</span>
          {incoming > 0 ? (
            <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
              {incoming}
            </span>
          ) : null}
        </button>
      </div>

      <div className="mt-3 flex-1 overflow-y-auto px-2 pb-3">
        <p className="mb-1 px-2 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
          Conversations
        </p>

        {dms.length === 0 ? (
          <p className="px-2 py-1 text-xs leading-relaxed text-slate-600">
            No conversations yet. Add a friend, then press the plus.
          </p>
        ) : (
          dms.map((entry) => {
            const active = entry.dm.id === activeDmId && view === 'dms';
            const status = presence[entry.dm.peer.id] ?? entry.dm.peer.status;
            return (
              <button
                key={entry.dm.id}
                type="button"
                onClick={() => {
                  store.set({ view: 'dms' });
                  setActiveDm(entry.dm.id);
                }}
                className={`group flex w-full items-center gap-2 rounded-lg px-2 py-[6px] text-left text-sm transition ${
                  active
                    ? 'bg-ink-700 text-white'
                    : entry.unread > 0
                      ? 'text-slate-100 hover:bg-ink-800'
                      : 'text-slate-400 hover:bg-ink-800/70 hover:text-slate-200'
                }`}
              >
                <Avatar
                  name={entry.dm.peer.displayName}
                  color={entry.dm.peer.avatarColor}
                  size={26}
                  status={status}
                  src={entry.dm.peer.avatarUrl}
                />
                <span
                  className={`min-w-0 flex-1 truncate ${entry.unread > 0 ? 'font-semibold' : ''}`}
                >
                  {entry.dm.peer.displayName}
                </span>
                {dmCalls[entry.dm.id] ? (
                  <span
                    className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-tide-400"
                    title="Calling you"
                  />
                ) : entry.unread > 0 ? (
                  <span className="rounded-full bg-tide-400 px-1.5 py-0.5 text-[10px] font-bold text-ink-900">
                    {entry.unread > 99 ? '99+' : entry.unread}
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      <UserPanel />
    </aside>
  );
}

/* --------------------------------------------------------------- dm thread */

export function DmView() {
  const view = useApp((state) => state.view);
  const dmId = useApp((state) => state.activeDmId);
  const dm = useApp((state) => dmById(state, state.activeDmId));

  if (view === 'friends') return <FriendsView />;

  if (!dm || !dmId) {
    return (
      <div className="flex h-full items-center justify-center bg-ink-800">
        <EmptyState
          icon={<MessageSquarePlus size={26} />}
          title="Pick a conversation"
          body="Open a friend on the left, or start a new message with someone by username."
          action={
            <Button onClick={() => store.set({ modal: { kind: 'new-dm' } })}>
              New message
            </Button>
          }
        />
      </div>
    );
  }

  return <DmThread dmId={dmId} peer={dm.peer} />;
}

function callTime(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function DmThread({ dmId, peer }: { dmId: string; peer: User }) {
  useEffect(() => {
    void loadDmMessages(dmId);
    markDmRead(dmId);
  }, [dmId]);

  const status = useApp((state) => state.presence[peer.id] ?? peer.status);
  const voice = useApp((state) => state.voice);
  const incomingCall = useApp((state) => state.dmCalls[dmId] ?? null);
  const inCall = voice.channelId === `dm:${dmId}`;
  const [ignored, setIgnored] = useState(false);
  const [tick, setTick] = useState(Date.now());
  const startedAt = useRef<number | null>(null);

  useEffect(() => {
    setIgnored(false);
  }, [dmId]);

  // A ring that nobody answers stops showing after 45 seconds.
  useEffect(() => {
    if (!incomingCall) return;
    const timer = window.setTimeout(() => dismissDmCall(dmId), 45_000);
    return () => window.clearTimeout(timer);
  }, [incomingCall, dmId]);

  useEffect(() => {
    if (inCall) {
      if (!startedAt.current) startedAt.current = Date.now();
      const timer = window.setInterval(() => setTick(Date.now()), 1000);
      return () => window.clearInterval(timer);
    }
    startedAt.current = null;
    return;
  }, [inCall]);

  function toggleCall() {
    if (inCall) {
      leaveVoice();
      return;
    }
    void joinVoice(`dm:${dmId}`);
  }

  // The share button and the picture window both read this, so a shared screen
  // appears and disappears on its own.
  const screens = useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  void screens;
  const sharing = isScreenSharing();

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink-700/80 px-3 sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <Avatar
          name={peer.displayName}
          color={peer.avatarColor}
          size={24}
          status={status}
          src={peer.avatarUrl}
        />
        <div className="min-w-0">
          <h1 className="truncate text-[0.95rem] font-semibold text-white">{peer.displayName}</h1>
          <p className="truncate text-[11px] text-slate-500">@{peer.username}</p>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={openFriends}
            className="rounded-lg px-2 py-1.5 text-xs text-slate-500 transition hover:bg-ink-700 hover:text-slate-200"
          >
            Friends
          </button>
          <button
            type="button"
            onClick={toggleCall}
            title={inCall ? 'Leave call' : 'Call'}
            aria-label={inCall ? 'Leave call' : 'Call'}
            className={`rounded-lg p-1.5 transition ${
              inCall
                ? 'text-tide-300 hover:bg-tide-500/10'
                : 'text-slate-500 hover:bg-ink-700 hover:text-slate-200'
            }`}
          >
            {inCall ? <PhoneOff size={14} /> : <Phone size={14} />}
          </button>
          <button
            type="button"
            onClick={() =>
              openModal({
                kind: 'report',
                target: { userId: peer.id, label: `@${peer.username}` },
              })
            }
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-ink-700 hover:text-slate-200"
            aria-label="Report this person"
            title="Report this person"
          >
            <Flag size={14} />
          </button>
        </div>
      </header>

      {incomingCall && !inCall && !ignored ? (
        <div className="mx-3 mt-3 flex items-center gap-3 rounded-2xl border border-tide-500/40 bg-tide-500/10 px-3 py-2.5 sm:mx-5">
          <Avatar
            name={incomingCall.displayName}
            color={incomingCall.avatarColor}
            size={34}
            src={incomingCall.avatarUrl}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-tide-100">
              {incomingCall.displayName} is calling
            </p>
            <p className="text-[11px] text-tide-200/70">One to one voice call</p>
          </div>
          <button
            type="button"
            onClick={() => void joinVoice(`dm:${dmId}`)}
            className="rounded-lg bg-tide-400 px-3 py-1.5 text-xs font-semibold text-ink-900 transition hover:bg-tide-300"
          >
            Join
          </button>
          <button
            type="button"
            onClick={() => {
              setIgnored(true);
              dismissDmCall(dmId);
            }}
            className="rounded-lg border border-ink-600 px-3 py-1.5 text-xs text-slate-300 transition hover:text-white"
          >
            Ignore
          </button>
        </div>
      ) : null}

      <DmMessageList dmId={dmId} peer={peer} />

      {inCall ? (
        <div className="mx-3 mb-1 flex items-center gap-2 rounded-xl border border-tide-500/30 bg-tide-500/[0.07] px-3 py-2 sm:mx-5">
          <Avatar name={peer.displayName} color={peer.avatarColor} size={26} src={peer.avatarUrl} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-tide-100">In a call with {peer.displayName}</p>
            <p className="text-[10px] text-slate-400">
              {callTime(voice.connecting ? 0 : tick - (startedAt.current ?? tick))}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setMuted(!voice.muted)}
            title={voice.muted ? 'Unmute' : 'Mute'}
            className={`rounded-lg p-1.5 transition ${
              voice.muted ? 'text-amber-300 hover:bg-ink-700' : 'text-slate-400 hover:bg-ink-700'
            }`}
          >
            {voice.muted ? <MicOff size={15} /> : <Mic size={15} />}
          </button>
          <button
            type="button"
            onClick={() => {
              if (sharing) void stopScreenShare();
              else void startScreenShare();
            }}
            title={sharing ? 'Stop sharing' : 'Share screen'}
            aria-label={sharing ? 'Stop sharing' : 'Share screen'}
            aria-pressed={sharing}
            className={`rounded-lg p-1.5 transition ${
              sharing ? 'bg-tide-500/20 text-tide-200' : 'text-slate-400 hover:bg-ink-700'
            }`}
          >
            <MonitorUp size={15} />
          </button>
          <button
            type="button"
            onClick={() => leaveVoice()}
            title="Leave call"
            className="rounded-lg bg-rose-500/90 p-1.5 text-white transition hover:bg-rose-500"
          >
            <PhoneOff size={15} />
          </button>
        </div>
      ) : null}

      {inCall ? <DmScreens /> : null}

      <DmComposer dmId={dmId} peer={peer} />
    </div>
  );
}

/** Every screen on show in this one to one call, with a window for each. */
function DmScreens() {
  const version = useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  void version;
  const shares = screenShares();
  if (!shares.length) return null;
  return (
    <div className="mx-3 mb-1 space-y-2 sm:mx-5">
      {shares.map((share) => (
        <div
          key={share.userId}
          className="overflow-hidden rounded-xl border border-ink-700 bg-black"
        >
          <p className="px-2 py-1 text-[11px] text-slate-400">
            {share.local ? 'You are sharing your screen' : 'Their screen'}
          </p>
          <ScreenVideo stream={share.stream} />
        </div>
      ))}
    </div>
  );
}

function ScreenVideo({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.srcObject = stream;
    void node.play().catch(() => undefined);
  }, [stream]);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      className="max-h-[320px] w-full bg-black object-contain"
    />
  );
}

function DmMessageList({ dmId, peer }: { dmId: string; peer: User }) {
  const messages = useApp((state) => state.dmMessages[dmId] ?? NO_MESSAGES);
  const currentUserId = useApp((state) => state.user?.id ?? null);
  const own = useApp((state) => state.user);
  const presence = useApp((state) => state.presence);
  const [editingId, setEditingId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const members: GuildMember[] = own ? [asMember(own), asMember(peer)] : [asMember(peer)];

  useLayoutEffect(() => {
    stick.current = true;
    setEditingId(null);
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [dmId]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && stick.current) node.scrollTop = node.scrollHeight;
  }, [messages]);

  return (
    <div className="min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={() => {
          const node = scrollRef.current;
          if (!node) return;
          stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
        }}
        className="h-full overflow-y-auto overflow-x-hidden px-3 pb-4 pt-4 sm:px-5"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="w-full max-w-sm overflow-hidden rounded-2xl border border-ink-700/60">
              <Banner src={peer.bannerUrl} color={peer.avatarColor} height={82} />
            </div>
            <Avatar
              name={peer.displayName}
              color={peer.avatarColor}
              size={56}
              src={peer.avatarUrl}
            />
            <p className="font-display text-lg font-semibold text-white">{peer.displayName}</p>
            <p className="max-w-xs text-sm text-slate-500">
              This is the start of your conversation with @{peer.username}.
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
                  isOwn={currentUserId === message.authorId}
                  canDelete={currentUserId === message.authorId}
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
    </div>
  );
}

function DmComposer({ dmId, peer }: { dmId: string; peer: User }) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [media, setMedia] = useState<{ id: string; url: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);
  const typers = useApp((state) => state.typing[dmId] ?? NO_TYPERS);

  useEffect(() => {
    setValue('');
    setMedia(null);
    textareaRef.current?.focus();
  }, [dmId]);

  async function attach(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast('Pick a PNG, JPEG, WebP or GIF picture.', 'error');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast('That picture is too large. Keep it under 2 MB.', 'error');
      return;
    }
    setUploading(true);
    try {
      const { media: uploaded } = await api.uploadImage(file, 'message');
      setMedia(uploaded);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not upload that picture.', 'error');
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  }

  const typing = typers.filter((entry) => entry.until > Date.now());

  function autoGrow() {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }

  async function submit() {
    const content = value.trim();
    if ((!content && !media) || sending || uploading) return;
    setSending(true);
    // Keep the words when the send is refused.
    const sent = await sendDmMessage(dmId, content, media?.id ?? null);
    if (sent) {
      setValue('');
      setMedia(null);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  return (
    <div className="shrink-0 px-3 pb-4 pt-1 sm:px-5">
      <div className="flex h-5 items-center gap-1.5 px-1 text-[11px] text-slate-400">
        {typing.length > 0 ? <span>{peer.displayName} is typing…</span> : null}
      </div>
      {media || uploading ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-ink-650 bg-ink-750/80 px-2.5 py-1.5">
          {media ? (
            <img
              src={media.url}
              alt="Picture ready to send"
              className="h-10 w-10 rounded-lg border border-ink-600 object-cover"
            />
          ) : (
            <span className="text-[11px] text-slate-400">Uploading…</span>
          )}
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
            {media ? 'Picture ready. Add words or press send.' : ''}
          </span>
          {media ? (
            <button
              type="button"
              onClick={() => setMedia(null)}
              title="Remove the picture"
              aria-label="Remove the picture"
              className="rounded p-0.5 text-slate-500 transition hover:bg-ink-650 hover:text-white"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex items-end gap-2 rounded-2xl border border-ink-650 bg-ink-750/80 px-3 py-2 transition focus-within:border-tide-500/40">
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => void attach(event.target.files?.[0])}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Send a picture"
          aria-label="Send a picture"
          className="mb-0.5 rounded-lg p-1.5 text-slate-500 transition hover:bg-ink-650 hover:text-white disabled:opacity-50"
        >
          <ImagePlus size={17} />
        </button>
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
              void api.dmTyping(dmId).catch(() => undefined);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={`Message ${peer.displayName}`}
          maxLength={4000}
          className="max-h-[200px] min-h-[26px] flex-1 resize-none bg-transparent py-1 text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={(!value.trim() && !media) || sending || uploading}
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

const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];

/* ------------------------------------------------------------------ friends */

type Tab = 'all' | 'online' | 'pending' | 'add';

export function FriendsView() {
  const friends = useApp((state) => state.friends);
  const presence = useApp((state) => state.presence);
  const [tab, setTab] = useState<Tab>('all');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const incoming = friends?.incoming.length ?? 0;

  useEffect(() => {
    void refreshFriends();
  }, []);

  const statusOf = (user: User) => presence[user.id] ?? user.status;
  const all = friends?.friends ?? [];
  const online = all.filter((user) => statusOf(user) !== 'offline' && statusOf(user) !== 'invisible');
  const pending = (friends?.incoming ?? []).length + (friends?.outgoing ?? []).length;

  async function addFriend(event: React.FormEvent) {
    event.preventDefault();
    const name = handle.trim().replace(/^@/, '');
    if (!name || busy) return;
    setBusy(true);
    try {
      await api.requestFriend(name);
      setHandle('');
      toast('Friend request sent.', 'success');
      await refreshFriends();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send that request.', 'error');
    }
    setBusy(false);
  }

  const tabs: { key: Tab; label: string }[] = [
    { key: 'all', label: `All ${all.length}` },
    { key: 'online', label: `Online ${online.length}` },
    { key: 'pending', label: `Pending ${pending}` },
    { key: 'add', label: 'Add friend' },
  ];

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-ink-700/80 px-3 sm:px-4">
        <button
          type="button"
          onClick={() => store.set({ mobile: 'channels' })}
          className="-ml-1 rounded-lg p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white md:hidden"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <Users size={17} className="text-slate-400" />
        <h1 className="text-[0.95rem] font-semibold text-white">Friends</h1>
        {incoming > 0 ? (
          <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
            {incoming} new
          </span>
        ) : null}
      </header>

      <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-ink-700/80 px-3 py-2">
        {tabs.map((entry) => (
          <button
            key={entry.key}
            type="button"
            onClick={() => setTab(entry.key)}
            className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
              tab === entry.key
                ? 'bg-ink-700 text-white'
                : 'text-slate-400 hover:bg-ink-750 hover:text-slate-200'
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {tab === 'add' ? (
          <form onSubmit={addFriend} className="max-w-md space-y-3">
            <Field label="Add a friend" hint="username">
              <div className="flex gap-2">
                <input
                  className={inputClass}
                  value={handle}
                  onChange={(event) => setHandle(event.target.value)}
                  placeholder="tidewalker"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={20}
                />
                <Button type="submit" disabled={busy || !handle.trim()} className="shrink-0">
                  {busy ? 'Sending…' : 'Send'}
                </Button>
              </div>
            </Field>
            <p className="text-xs leading-relaxed text-slate-500">
              They see the request in the Pending tab and can accept it. You need their exact
              username, without the @.
            </p>
          </form>
        ) : null}

        {tab === 'pending' ? (
          <div className="space-y-6">
            <section>
              <h2 className="mb-2 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
                Incoming — {friends?.incoming.length ?? 0}
              </h2>
              {(friends?.incoming ?? []).length === 0 ? (
                <p className="text-sm text-slate-500">No requests waiting.</p>
              ) : (
                (friends?.incoming ?? []).map(({ user }) => (
                  <div
                    key={user.id}
                    className="flex items-center gap-3 border-t border-ink-700/60 py-2.5"
                  >
                    <Avatar
                      name={user.displayName}
                      color={user.avatarColor}
                      size={34}
                      status={statusOf(user)}
                      src={user.avatarUrl}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-slate-100">
                        {user.displayName}
                      </p>
                      <p className="truncate text-xs text-slate-500">@{user.username}</p>
                    </div>
                    <Button
                      variant="primary"
                      className="px-3 py-1.5 text-xs"
                      onClick={() =>
                        void api
                          .acceptFriend(user.id)
                          .then(() => refreshFriends())
                          .then(() => toast(`You and ${user.displayName} are friends.`, 'success'))
                          .catch((error: Error) => toast(error.message, 'error'))
                      }
                    >
                      <Check size={14} /> Accept
                    </Button>
                    <Button
                      variant="subtle"
                      className="px-3 py-1.5 text-xs"
                      onClick={() =>
                        void api
                          .declineFriend(user.id)
                          .then(() => refreshFriends())
                          .catch((error: Error) => toast(error.message, 'error'))
                      }
                    >
                      <X size={14} />
                    </Button>
                  </div>
                ))
              )}
            </section>

            <section>
              <h2 className="mb-2 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-500">
                Sent — {friends?.outgoing.length ?? 0}
              </h2>
              {(friends?.outgoing ?? []).length === 0 ? (
                <p className="text-sm text-slate-500">Nothing sent yet.</p>
              ) : (
                (friends?.outgoing ?? []).map(({ user }) => (
                  <div
                    key={user.id}
                    className="flex items-center gap-3 border-t border-ink-700/60 py-2.5"
                  >
                    <Avatar
                      name={user.displayName}
                      color={user.avatarColor}
                      size={34}
                      src={user.avatarUrl}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-slate-100">
                        {user.displayName}
                      </p>
                      <p className="truncate text-xs text-slate-500">Waiting for them</p>
                    </div>
                    <Button
                      variant="ghost"
                      className="px-3 py-1.5 text-xs"
                      onClick={() =>
                        void api
                          .removeFriend(user.id)
                          .then(() => refreshFriends())
                          .catch((error: Error) => toast(error.message, 'error'))
                      }
                    >
                      Cancel
                    </Button>
                  </div>
                ))
              )}
            </section>
          </div>
        ) : null}

        {tab === 'all' || tab === 'online' ? (
          <div>
            {(tab === 'all' ? all : online).length === 0 ? (
              <p className="text-sm text-slate-500">
                {tab === 'online' ? 'Nobody is online right now.' : 'Your list is empty.'}
              </p>
            ) : (
              (tab === 'all' ? all : online).map((user) => (
                <div
                  key={user.id}
                  className="flex items-center gap-3 border-t border-ink-700/60 py-2.5 first:border-t-0"
                >
                  <Avatar
                    name={user.displayName}
                    color={user.avatarColor}
                    size={34}
                    status={statusOf(user)}
                    src={user.avatarUrl}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-slate-100">
                      {user.displayName}
                    </p>
                    <p className="truncate text-xs text-slate-500">@{user.username}</p>
                  </div>
                  <Button
                    variant="subtle"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void startDm(user.id)}
                  >
                    <MessageSquarePlus size={14} /> Message
                  </Button>
                  <Button
                    variant="ghost"
                    className="px-2 py-1.5 text-xs"
                    title="Remove friend"
                    onClick={() => {
                      if (!window.confirm(`Remove ${user.displayName} from your friends?`)) return;
                      void api
                        .removeFriend(user.id)
                        .then(() => refreshFriends())
                        .catch((error: Error) => toast(error.message, 'error'));
                    }}
                  >
                    <UserMinus size={14} />
                  </Button>
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ new message */

export function NewDmModal() {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchUser[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const term = query.trim().replace(/^@/, '');
    if (term.length < 1) {
      setResults(null);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void api
        .searchUsers(term)
        .then((data) => {
          if (alive) setResults(data.users);
        })
        .catch(() => undefined);
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  async function pick(user: SearchUser) {
    if (busyId) return;
    setBusyId(user.id);
    if (user.relation === 'none') {
      try {
        await api.requestFriend(user.username);
        toast(`Friend request sent to ${user.displayName}.`, 'success');
        await refreshFriends();
      } catch (error) {
        toast(error instanceof Error ? error.message : 'Could not send the request.', 'error');
      }
      setBusyId(null);
      return;
    }
    store.set({ modal: { kind: 'none' } });
    await startDm(user.id);
  }

  return (
    <Modal
      title="New message"
      subtitle="Search by username. Friends open a chat; anyone else gets a friend request."
      onClose={() => store.set({ modal: { kind: 'none' } })}
    >
      <div className="space-y-3">
        <div className="relative">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
          <input
            className={`${inputClass} pl-9`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search a username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            maxLength={20}
          />
        </div>

        <div className="max-h-72 space-y-1 overflow-y-auto">
          {results === null ? (
            <p className="px-1 py-2 text-xs text-slate-500">
              Type at least one letter. Results show whether you are already friends.
            </p>
          ) : results.length === 0 ? (
            <p className="px-1 py-2 text-xs text-slate-500">Nobody matches that username.</p>
          ) : (
            results.map((user) => (
              <button
                key={user.id}
                type="button"
                onClick={() => void pick(user)}
                disabled={Boolean(busyId) || user.relation === 'self'}
                className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left transition hover:bg-ink-750 disabled:opacity-50"
              >
                <Avatar
                  name={user.displayName}
                  color={user.avatarColor}
                  size={32}
                  status={user.status}
                  src={user.avatarUrl}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-100">
                    {user.displayName}
                  </span>
                  <span className="block truncate text-xs text-slate-500">@{user.username}</span>
                </span>
                <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  {user.relation === 'friend'
                    ? 'Message'
                    : user.relation === 'incoming'
                      ? 'Accept in Friends'
                      : user.relation === 'outgoing'
                        ? 'Request sent'
                        : user.relation === 'self'
                          ? 'You'
                          : 'Add'}
                </span>
                <UserPlus size={14} className="shrink-0 text-slate-600" />
              </button>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------- misc */

export function DmRailBadge() {
  const unread = useApp((state) => state.dms.reduce((total, entry) => total + entry.unread, 0));
  if (!unread) return null;
  return (
    <span className="absolute -right-0.5 -top-0.5 min-w-[16px] rounded-full bg-tide-400 px-1 text-center text-[9px] font-bold leading-4 text-ink-900">
      {unread > 9 ? '9+' : unread}
    </span>
  );
}

export function FriendDot({ status }: { status: User['status'] }) {
  return <StatusDot status={status} ring={false} size={8} />;
}

export { openDms, fullStamp };
