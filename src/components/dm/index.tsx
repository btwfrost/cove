import { useEffect, useState, useSyncExternalStore } from 'react';
import { Check, MessageSquarePlus, Phone, PhoneMissed, X } from 'lucide-react';
import {
  dismissDmCall,
  dmById,
  dropLocalDms,
  store,
  toast,
  upsertDmSummary,
  useApp,
} from '../../lib/store';
import { joinVoice, leaveVoice } from '../../lib/socket';
import {
  camerasVersion,
  isCameraOn,
  isScreenSharing,
  screensVersion,
  setCallDialing,
  setMuted,
  startCamera,
  startScreenShare,
  stopCamera,
  stopScreenShare,
  subscribeCameras,
  subscribeScreens,
} from '../../lib/voice';
import { loadDmMessages, markDmRead } from '../../lib/chat';
import { shownPresence } from '../../lib/presence';
import { api } from '../../lib/api';
import { askNotifyPermission } from '../../lib/notify';
import type { DirectMessage, Message, MissedCall } from '../../lib/types';
import { Button } from '../ui';
import { VoiceMixer } from '../voiceMixer';
import { CallBar, DmScreens, IncomingCall } from './callStrip';
import { DmComposer } from './dmComposer';
import { DmHeader } from './dmHeader';
import { DmMessageList } from './dmMessages';
import { FriendsView } from './friendsView';
import { callTime, dmAvatarMember, dmMembersOf, dmTitle } from './shared';

const NO_ROOM: { userId: string; muted: boolean; deafened: boolean }[] = [];
const NO_DM_MESSAGES: Message[] = [];

/** The right-hand side when a conversation is open. */
export function DmView() {
  const view = useApp((state) => state.view);
  const dmId = useApp((state) => state.activeDmId);
  const dm = useApp((state) => dmById(state, state.activeDmId));
  // A deep link sets the conversation id before the list arrives. Keep a calm
  // loading line during that fetch instead of a dead-end "Pick a conversation".
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!dmId || dm) {
      setWaited(false);
      return;
    }
    const timer = window.setTimeout(() => setWaited(true), 2500);
    return () => window.clearTimeout(timer);
  }, [dmId, dm]);

  if (view === 'friends') return <FriendsView />;

  if (!dm || !dmId) {
    if (dmId && !waited) {
      return (
        <div className="flex h-full items-center justify-center bg-ink-800 px-6 text-center text-sm text-slate-400">
          Opening conversation…
        </div>
      );
    }
    return (
      <div className="flex h-full items-center justify-center bg-ink-800 px-6">
        <div className="flex max-w-md flex-col items-center text-center">
          <div className="flex h-20 w-20 items-center justify-center rounded-full bg-[#41434a] text-white">
            <MessageSquarePlus size={40} />
          </div>
          <h2 className="mt-4 text-[20px] font-bold leading-6 text-white">
            Welcome to your direct messages
          </h2>
          <p className="mt-2 text-[15px] leading-6 text-ink-400">
            Pick a conversation from the left, or start a new one with a friend.
          </p>
          <Button className="mt-4" onClick={() => store.set({ modal: { kind: 'new-dm' } })}>
            New message
          </Button>
        </div>
      </div>
    );
  }

  return <DmThread dmId={dmId} dm={dm} />;
}

function DmThread({ dmId, dm }: { dmId: string; dm: DirectMessage }) {
  const own = useApp((state) => state.user);
  const selfId = own?.id ?? null;
  const peer = dm.peer;
  const isGroup = Boolean(dm.isGroup);
  const title = dmTitle(dm, selfId);
  const members = dmMembersOf(dm, own);
  const face = isGroup ? dmAvatarMember(dm, selfId) : peer;
  const requestPending = !isGroup && dm.requestState === 'pending';
  const incomingRequest = requestPending && dm.requestedBy !== selfId;
  const requestMessages = useApp((state) => state.dmMessages[dmId] ?? NO_DM_MESSAGES);
  const ownRequestMessage = requestMessages.some((message) => message.authorId === selfId);
  // The sender may write one message before the request shows up for the
  // other person. Once it is sent, the box waits for an answer.
  const canWriteRequest = requestPending && !incomingRequest && !ownRequestMessage;
  const [requestBusy, setRequestBusy] = useState(false);

  async function acceptRequest() {
    if (requestBusy) return;
    setRequestBusy(true);
    try {
      const result = await api.acceptDmRequest(dmId);
      upsertDmSummary(result.dm, result.unread);
      toast('Message request accepted.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not accept the request.', 'error');
    }
    setRequestBusy(false);
  }

  async function declineRequest() {
    if (requestBusy) return;
    setRequestBusy(true);
    try {
      await api.declineDmRequest(dmId);
      dropLocalDms([dmId]);
      toast('Message request declined.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not decline the request.', 'error');
    }
    setRequestBusy(false);
  }

  useEffect(() => {
    void loadDmMessages(dmId);
    markDmRead(dmId);
  }, [dmId]);

  // Coming back to the window on an open conversation reads what arrived while
  // the tab was in the background.
  useEffect(() => {
    const read = () => {
      if (document.hasFocus()) markDmRead(dmId);
    };
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.removeEventListener('focus', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [dmId]);

  const status = useApp((state) =>
    peer ? shownPresence(state.presence, peer, state.user?.id) : 'offline',
  );
  const lastSeen = useApp((state) => (peer ? state.lastSeenAt[peer.id] : undefined));
  const lastSeenStale = useApp((state) =>
    peer ? Boolean(state.presenceStale[peer.id]) : false,
  );
  const voice = useApp((state) => state.voice);
  const incomingCall = useApp((state) => state.dmCalls[dmId] ?? null);
  const activeCall = useApp((state) => state.dmActiveCalls[dmId] ?? null);
  const missedVersion = useApp((state) => state.missedVersion);
  const inCall = voice.channelId === `dm:${dmId}`;
  // The room list is the source of truth for who has joined. `voice.peers` is
  // only the snapshot from the first join and never gains a late answer.
  const roomMembers = useApp((state) => state.voiceRooms[`dm:${dmId}`] ?? NO_ROOM);
  const answered = roomMembers.some((entry) => entry.userId !== selfId);

  const [tick, setTick] = useState(Date.now());
  // One shared flag for the whole app: the call thread, the dock and the
  // ringtone all read it, so they agree on what is still ringing.
  const dialing = useApp((state) => state.voice.dialingDmId === dmId);
  const [missed, setMissed] = useState<MissedCall[]>([]);
  const dismissMissed = async (missedId: string) => {
    try {
      await api.dismissMissedCall(dmId, missedId);
      setMissed((list) => list.filter((item) => item.id !== missedId));
    } catch {
      // Keep the card so the dismissal can be tried again.
    }
  };

  useEffect(() => {
    let alive = true;
    api
      .missedCalls(dmId)
      .then((result) => {
        if (alive) setMissed(result.missed);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [dmId, missedVersion]);

  // The ring and the missed-call timer are global (see callRinger.tsx), so a
  // call rings even when another conversation or a server is on screen.

  useEffect(() => {
    if (!inCall) return;
    const timer = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [inCall]);

  // The ringing bar stays until someone joins. Joining the room alone is not
  // an answer, and the ICE wait before `connecting` is not a failure.
  useEffect(() => {
    if (dialing && answered) setCallDialing(null);
  }, [dialing, answered]);

  // A blocked microphone sets an error. Only that, or the timeout below, ends
  // the ringing state early; a slow ICE lookup must not cancel the call.
  useEffect(() => {
    if (voice.error && dialing) setCallDialing(null);
  }, [voice.error, dialing]);

  // The ring card and its 45-second timer belong to a call that is not joined.
  // Clear both the moment this call connects, so a late timer cannot hang up.
  useEffect(() => {
    if (inCall) dismissDmCall(dmId);
  }, [inCall, dmId]);

  function toggleCall() {
    if (dialing || inCall) {
      setCallDialing(null);
      leaveVoice();
      return;
    }
    setCallDialing(dmId);
    // This click is a good moment to ask for call notices in the browser.
    askNotifyPermission();
    void joinVoice(`dm:${dmId}`);
  }

  // A shared screen appears and disappears on its own; subscribe so the share
  // button and the video card update without a second state change.
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);
  const sharing = isScreenSharing();
  const camera = isCameraOn();
  const speaking = isGroup
    ? roomMembers.some(
        (entry) => entry.userId !== selfId && Boolean(voice.speaking[entry.userId]),
      )
    : Boolean(peer && voice.speaking[peer.id]);

  return (
    <div data-dm-view className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <DmHeader
        dm={dm}
        status={status}
        lastSeen={lastSeen}
        stale={lastSeenStale}
        inCall={inCall || dialing}
        onToggleCall={toggleCall}
        hideCall={requestPending}
      />

      {requestPending ? (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 text-xs ${
            incomingRequest
              ? 'border-tide-500/20 bg-tide-500/10 text-slate-200'
              : 'border-amber-400/20 bg-amber-400/[0.06] text-amber-100'
          }`}
        >
          {incomingRequest ? (
            <>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-white">
                  Message request from {peer?.displayName ?? 'someone'}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Accept to reply, call and add people. Decline removes this request.
                </p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  disabled={requestBusy}
                  onClick={() => void acceptRequest()}
                  className="inline-flex items-center gap-1 rounded-[4px] bg-tide-400 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-tide-500 disabled:opacity-50"
                >
                  <Check size={12} /> Accept
                </button>
                <button
                  type="button"
                  disabled={requestBusy}
                  onClick={() => void declineRequest()}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-ink-600 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                >
                  <X size={12} /> Decline
                </button>
              </div>
            </>
          ) : (
            <div className="min-w-0 flex-1">
              <p className="font-semibold">
                {canWriteRequest ? 'Message request' : 'Message request sent'}
              </p>
              <p className="mt-0.5 text-[11px] text-amber-200/70">
                {canWriteRequest
                  ? `Send one message. ${peer?.displayName ?? 'They'} will see it as a message request and can accept or decline.`
                  : `Wait for ${peer?.displayName ?? 'them'} to accept before sending more or calling.`}
              </p>
            </div>
          )}
        </div>
      ) : null}

      {incomingCall && !inCall && !requestPending ? (
        <IncomingCall
          call={incomingCall}
          isGroup={isGroup}
          groupTitle={title}
          onJoin={() => {
            askNotifyPermission();
            void joinVoice(`dm:${dmId}`);
          }}
          onIgnore={() => {
            dismissDmCall(dmId);
            if (!isGroup) void api.declineCall(dmId);
          }}
        />
      ) : null}

      {isGroup && activeCall && !inCall && !dialing && !incomingCall ? (
        <div className="mx-3 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#232428] px-3.5 py-3 shadow-panel sm:mx-5">
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-400">
              <Phone size={18} />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-white">Voice call in progress</span>
              <span className="block text-xs text-slate-400">
                {activeCall.count === 1
                  ? '1 person is in a call in this group.'
                  : `${activeCall.count} people are in a call in this group.`}
              </span>
            </span>
          </span>
          <button
            type="button"
            data-call-join
            onClick={() => void joinVoice(`dm:${dmId}`)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#248046] px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-[#1a6334]"
          >
            <Phone size={13} /> Join call
          </button>
        </div>
      ) : null}

      {missed.length > 0 ? (
        <div data-missed-calls className="mx-3 mt-2 space-y-1.5 sm:mx-5">
          {missed.map((entry) => (
            <div
              key={entry.id}
              data-missed-call
              className="flex items-center gap-2.5 rounded-xl border border-white/[0.06] bg-[#232428]/90 px-3 py-2"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-rose-500/15 text-rose-400">
                <PhoneMissed size={15} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-semibold text-white">
                  {isGroup ? 'Missed group call' : 'Missed call'} from{' '}
                  {entry.caller.displayName}
                </span>
                <span className="block truncate text-[11px] text-slate-400">
                  {new Date(entry.createdAt).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  {isGroup ? '' : ' · Voice call'}
                </span>
              </span>
              {!inCall && !dialing && !requestPending ? (
                <button
                  type="button"
                  data-call-back
                  onClick={() => {
                    void dismissMissed(entry.id);
                    toggleCall();
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#248046] px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-[#1a6334]"
                >
                  <Phone size={11} /> Call back
                </button>
              ) : null}
              <button
                type="button"
                aria-label="Dismiss missed call"
                onClick={() => void dismissMissed(entry.id)}
                className="rounded-full p-1.5 text-slate-500 transition hover:bg-white/10 hover:text-white"
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <DmMessageList dmId={dmId} dm={dm} />

      {inCall || dialing ? (
        <CallBar
          peer={peer ?? undefined}
          groupTitle={isGroup ? title : undefined}
          groupColor={face?.avatarColor}
          muted={voice.muted}
          speaking={speaking}
          sharing={sharing}
          camera={camera}
          connecting={voice.connecting || (dialing && !answered)}
          seconds={callTime(voice.connectedAt ? tick - voice.connectedAt : 0)}
          onMute={() => setMuted(!voice.muted)}
          onShare={() => {
            if (sharing) void stopScreenShare();
            else void startScreenShare();
          }}
          onCamera={() => {
            if (camera) void stopCamera();
            else void startCamera();
          }}
          onLeave={() => {
            setCallDialing(null);
            leaveVoice();
          }}
        />
      ) : null}

      {inCall ? (
        <VoiceMixer
          people={members
            .filter((member) => member.id !== selfId)
            .map((member) => ({ id: member.id, name: member.displayName }))}
        />
      ) : null}

      {inCall ? <DmScreens members={members} selfId={selfId} group={isGroup} /> : null}

      {requestPending && !canWriteRequest ? null : <DmComposer dmId={dmId} dm={dm} />}
    </div>
  );
}
