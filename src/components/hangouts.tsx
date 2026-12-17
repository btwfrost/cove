import { useEffect, useRef, useState, type FormEvent, useSyncExternalStore } from 'react';
import {
  ArrowLeft,
  Loader2,
  MessageCircle,
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneOff,
  Plus,
  Send,
  UsersRound,
  Video,
  VideoOff,
} from 'lucide-react';
import { api } from '../lib/api';
import { closeModal, store, toast, useApp } from '../lib/store';
import { joinVoice, leaveVoice } from '../lib/socket';
import {
  cameraFeeds,
  cameraMirror,
  camerasVersion,
  isCameraOn,
  isScreenSharing,
  screenShares,
  screensVersion,
  setMuted,
  startCamera,
  startScreenShare,
  stopCamera,
  stopScreenShare,
  subscribeCameras,
  subscribeScreens,
} from '../lib/voice';
import type { Hangout, HangoutMessage, User } from '../lib/types';
import { Avatar, Button, Field, Modal, inputClass } from './ui';
import { CameraMenu } from './cameraMenu';
import { VideoSurface } from './videoSurface';
import { ScreenCard } from './screenCard';

/**
 * Hangouts: a small group chat with friends and a voice room in the same
 * window. The chat polls while it is open, so it works before a dedicated
 * realtime event is added.
 */
export function HangoutsModal() {
  const me = useApp((state) => state.user);
  const friends = useApp((state) => state.friends?.friends ?? []);
  const [hangouts, setHangouts] = useState<Hangout[]>([]);
  const [active, setActive] = useState<Hangout | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [listAttempt, setListAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setListError('');
    void api
      .hangouts()
      .then(({ hangouts: list }) => {
        if (alive) setHangouts(list);
      })
      .catch((error) => {
        if (alive) {
          setListError(error instanceof Error ? error.message : 'Could not load hangouts.');
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [listAttempt]);

  function addHangout(hangout: Hangout) {
    setHangouts((list) => [hangout, ...list.filter((entry) => entry.id !== hangout.id)]);
    setActive(hangout);
    setCreating(false);
  }

  return (
    <Modal
      title={active ? active.name : creating ? 'Start a hangout' : 'Hangouts'}
      subtitle={
        active
          ? `${active.members.map((member) => member.displayName).join(', ')}`
          : creating
            ? 'Pick a few friends. You can talk together in one place.'
            : 'A small group chat with a voice room for everyone in it.'
      }
      onClose={closeModal}
      width="max-w-lg"
    >
      {active ? (
        <HangoutChat
          hangout={active}
          me={me}
          onBack={() => setActive(null)}
        />
      ) : creating ? (
        <CreateHangout
          friends={friends.filter((friend) => friend.id !== me?.id)}
          onCancel={() => setCreating(false)}
          onCreated={addHangout}
        />
      ) : (
        <div className="space-y-3">
          <div className="flex justify-end">
            <Button type="button" onClick={() => setCreating(true)}>
              <Plus size={15} /> New hangout
            </Button>
          </div>
          {loading ? (
            <p className="flex items-center gap-2 py-6 text-sm text-slate-500">
              <Loader2 size={15} className="animate-spin" /> Loading hangouts…
            </p>
          ) : listError ? (
            <div className="rounded-lg border border-rose-500/20 bg-rose-500/10 p-5 text-center">
              <p className="text-sm text-rose-200">{listError}</p>
              <button
                type="button"
                onClick={() => setListAttempt((attempt) => attempt + 1)}
                className="mt-2 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-ink-500 hover:text-white"
              >
                Try again
              </button>
            </div>
          ) : hangouts.length === 0 ? (
            <div className="rounded-lg border border-ink-700 bg-ink-900/60 p-5 text-center">
              <UsersRound size={24} className="mx-auto text-slate-500" />
              <p className="mt-2 text-sm font-medium text-slate-200">No hangouts yet</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                Make one with a friend or a few friends. Everyone in it sees the same messages.
              </p>
            </div>
          ) : (
            <ul className="space-y-1.5">
              {hangouts.map((hangout) => (
                <li key={hangout.id}>
                  <button
                    type="button"
                    onClick={() => setActive(hangout)}
                    className="flex w-full items-center gap-3 rounded-[4px] border border-ink-700 bg-ink-850 px-3 py-2.5 text-left transition hover:border-ink-600 hover:bg-ink-800"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-tide-500/10 text-tide-300">
                      <MessageCircle size={17} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold text-slate-100">
                        {hangout.name}
                      </span>
                      <span className="block truncate text-xs text-slate-500">
                        {hangout.members.length} people ·{' '}
                        {hangout.members.map((member) => member.displayName).join(', ')}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}

function CreateHangout({
  friends,
  onCancel,
  onCreated,
}: {
  friends: User[];
  onCancel: () => void;
  onCreated: (hangout: Hangout) => void;
}) {
  const [name, setName] = useState('Hangout');
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  function toggle(id: string) {
    setChosen((list) =>
      list.includes(id) ? list.filter((entry) => entry !== id) : list.length < 9 ? [...list, id] : list,
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !chosen.length) return;
    setBusy(true);
    try {
      const { hangout } = await api.createHangout({ name: name.trim(), memberIds: chosen });
      onCreated(hangout);
      toast(`${hangout.name} is open.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make the hangout.', 'error');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Hangout name">
        <input
          className={inputClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={32}
          minLength={2}
          required
        />
      </Field>
      <div>
        <p className="mb-2 text-xs font-medium text-slate-300">
          Friends <span className="text-slate-500">({chosen.length}/9)</span>
        </p>
        {friends.length === 0 ? (
          <p className="rounded-lg border border-ink-700 bg-ink-900/60 p-3 text-xs leading-relaxed text-slate-500">
            Add a friend first. Hangouts are for friends, not for strangers.
          </p>
        ) : (
          <div className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-ink-700 bg-ink-900/60 p-1.5">
            {friends.map((friend) => {
              const on = chosen.includes(friend.id);
              return (
                <button
                  key={friend.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggle(friend.id)}
                  className={`flex w-full items-center gap-2 rounded-[4px] px-2 py-1.5 text-left transition ${
                    on ? 'bg-tide-500/15 text-white' : 'text-slate-300 hover:bg-ink-800'
                  }`}
                >
                  <Avatar name={friend.displayName} color={friend.avatarColor} size={26} src={friend.avatarUrl} />
                  <span className="min-w-0 flex-1 truncate text-sm">{friend.displayName}</span>
                  <span
                    className={`flex h-4 w-4 items-center justify-center rounded border text-[10px] ${
                      on ? 'border-tide-400 bg-tide-400 text-white' : 'border-ink-600'
                    }`}
                  >
                    {on ? '✓' : ''}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !chosen.length || name.trim().length < 2}>
          {busy ? 'Starting…' : 'Start hangout'}
        </Button>
      </div>
    </form>
  );
}

const EMPTY_ROOM: { userId: string }[] = [];

function HangoutChat({
  hangout,
  me,
  onBack,
}: {
  hangout: Hangout;
  me: User | null;
  onBack: () => void;
}) {
  const [messages, setMessages] = useState<HangoutMessage[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [messagesError, setMessagesError] = useState('');
  const [messageAttempt, setMessageAttempt] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);
  // True from the click until the call connects, so closing during the mic
  // prompt still cancels the join.
  const startPending = useRef(false);
  const roomId = `hangout:${hangout.id}`;
  const voice = useApp((state) => state.voice);
  const inCall = voice.channelId === roomId;
  const room = useApp((state) => state.voiceRooms[roomId] ?? EMPTY_ROOM);
  const inRoom = room.filter((person) => person.userId !== me?.id).length + (inCall ? 1 : 0);
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  const feeds = inCall ? cameraFeeds() : [];
  const shares = inCall ? screenShares() : [];
  const camera = inCall && isCameraOn();
  const sharing = inCall && isScreenSharing();
  const nameOf = (userId: string) =>
    userId === me?.id
      ? (me?.displayName ?? 'You')
      : (hangout.members.find((member) => member.id === userId)?.displayName ?? 'Someone');

  // Closing the window ends this call. A hangout call has no hidden dock, so
  // leaving is honest instead of a voice call with no visible controls.
  useEffect(() => {
    return () => {
      if (startPending.current || store.get().voice.channelId === roomId) leaveVoice();
    };
  }, [roomId]);

  useEffect(() => {
    if (inCall) startPending.current = false;
  }, [inCall]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setMessagesError('');
    async function load() {
      try {
        const { messages: next } = await api.hangoutMessages(hangout.id);
        if (alive) {
          setMessages(next);
          setMessagesError('');
        }
      } catch (error) {
        if (alive) {
          setMessagesError(error instanceof Error ? error.message : 'Could not load messages.');
        }
      } finally {
        if (alive) setLoading(false);
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [hangout.id, messageAttempt]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'nearest' });
  }, [messages.length]);

  async function send() {
    const content = text.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      const { message } = await api.sendHangout(hangout.id, content);
      setMessages((list) => [...list, message]);
      setText('');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send the message.', 'error');
    }
    setBusy(false);
  }

  return (
    <div className="flex max-h-[68dvh] flex-col">
      <div className="mb-2 flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="rounded-[4px] p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          aria-label="Back to hangouts"
        >
          <ArrowLeft size={16} />
        </button>
        <p className="text-xs text-slate-500">
          {hangout.members.length} people in this hangout
        </p>
        <div className="ml-auto">
          {inCall ? (
            <div className="flex items-center gap-1.5">
              <span className="mr-1 text-xs font-medium text-tide-200">
                {voice.connecting ? 'Connecting…' : `In the call · ${Math.max(1, inRoom)}`}
              </span>
              <button
                type="button"
                onClick={() => setMuted(!voice.muted)}
                title={voice.muted ? 'Unmute' : 'Mute'}
                aria-label={voice.muted ? 'Unmute' : 'Mute'}
                className={`rounded-[4px] p-1.5 transition ${
                  voice.muted ? 'text-amber-300 hover:bg-ink-700' : 'text-slate-300 hover:bg-ink-700'
                }`}
              >
                {voice.muted ? <MicOff size={15} /> : <Mic size={15} />}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (camera) void stopCamera();
                  else void startCamera();
                }}
                title={camera ? 'Turn the camera off' : 'Turn the camera on'}
                aria-label={camera ? 'Turn the camera off' : 'Turn the camera on'}
                className={`rounded-[4px] p-1.5 transition ${
                  camera ? 'bg-tide-500/20 text-tide-200' : 'text-slate-300 hover:bg-ink-700'
                }`}
              >
                {camera ? <VideoOff size={15} /> : <Video size={15} />}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (sharing) void stopScreenShare();
                  else void startScreenShare();
                }}
                title={sharing ? 'Stop sharing' : 'Share screen'}
                aria-label={sharing ? 'Stop sharing' : 'Share screen'}
                className={`rounded-[4px] p-1.5 transition ${
                  sharing ? 'bg-tide-500/20 text-tide-200' : 'text-slate-300 hover:bg-ink-700'
                }`}
              >
                <MonitorUp size={15} />
              </button>
              <CameraMenu />
              <button
                type="button"
                onClick={() => leaveVoice()}
                title="Leave the call"
                aria-label="Leave the call"
                className="rounded-[4px] p-1.5 text-rose-300 transition hover:bg-rose-500/15"
              >
                <PhoneOff size={15} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={voice.connecting}
              onClick={() => {
                startPending.current = true;
                void joinVoice(roomId);
              }}
              className="inline-flex min-h-[32px] items-center gap-1.5 rounded-[4px] border border-tide-500/40 bg-tide-500/10 px-2.5 text-xs font-medium text-tide-100 transition hover:border-tide-400 hover:bg-tide-500/15 disabled:opacity-50"
            >
              <Phone size={13} /> {voice.connecting ? 'Connecting…' : 'Start voice'}
            </button>
          )}
        </div>
      </div>
      {feeds.length ? (
        <div className="mb-2 grid grid-cols-2 gap-1.5">
          {feeds.map((feed) => (
            <div
              key={feed.userId}
              className="overflow-hidden rounded-lg border border-ink-700 bg-black"
            >
              <div className="flex items-center gap-1 px-2 py-1 text-[10px] text-slate-400">
                <Video size={10} className="text-tide-300" />
                <span className="truncate">{nameOf(feed.userId)}</span>
                {feed.local ? <span className="text-slate-500">· you</span> : null}
              </div>
              <VideoSurface
                stream={feed.stream}
                muted
                mirror={feed.local && cameraMirror()}
                className="max-h-[150px] w-full"
              />
            </div>
          ))}
        </div>
      ) : null}
      {shares.length ? (
        <div className="mb-2 space-y-1.5">
          {shares.map((share) => (
            <ScreenCard
              key={`screen-${share.userId}`}
              stream={share.stream}
              title={`${nameOf(share.userId)}${share.local ? ' · you' : ''} · shared screen`}
              local={share.local}
              controls
              maxHeight="max-h-[190px]"
              className="rounded-lg border border-ink-700 bg-black"
            />
          ))}
        </div>
      ) : null}
      <div className="min-h-48 flex-1 space-y-3 overflow-y-auto rounded-lg border border-ink-700 bg-ink-900/60 p-3">
        {loading ? (
          <p className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 size={13} className="animate-spin" /> Loading messages…
          </p>
        ) : messagesError && messages.length === 0 ? (
          <div className="py-8 text-center">
            <p className="text-xs text-rose-200">{messagesError}</p>
            <button
              type="button"
              onClick={() => setMessageAttempt((attempt) => attempt + 1)}
              className="mt-2 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-ink-500 hover:text-white"
            >
              Try again
            </button>
          </div>
        ) : messages.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-500">
            Say hello. This is the start of {hangout.name}.
          </p>
        ) : (
          messages.map((message) => (
            <div key={message.id} className="flex gap-2">
              <Avatar
                name={message.author.displayName}
                color={message.author.avatarColor}
                size={28}
                src={message.author.avatarUrl}
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs">
                  <span className="font-semibold text-slate-200">
                    {message.author.displayName}
                  </span>{' '}
                  <span className="text-slate-600">
                    {new Date(message.createdAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </p>
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-300">
                  {message.content}
                </p>
              </div>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
      <div className="mt-2 flex items-end gap-2">
        <textarea
          aria-label={`Message ${hangout.name}`}
          className={`${inputClass} max-h-28 min-h-[42px] resize-none`}
          value={text}
          onChange={(event) => setText(event.target.value.slice(0, 4000))}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder={me ? `Message ${hangout.name}` : 'Write a message'}
          rows={1}
          maxLength={4000}
        />
        <Button
          type="button"
          aria-label="Send message"
          disabled={busy || !text.trim()}
          onClick={() => void send()}
        >
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
        </Button>
      </div>
    </div>
  );
}
