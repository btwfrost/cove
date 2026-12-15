import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { dismissDmCall, dmById, store, toast, useApp } from '../../lib/store';
import { joinVoice, leaveVoice } from '../../lib/socket';
import {
  camerasVersion,
  isCameraOn,
  isScreenSharing,
  screensVersion,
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
import type { DirectMessage } from '../../lib/types';
import { Button, EmptyState } from '../ui';
import { CallBar, DmScreens, IncomingCall } from './callStrip';
import { DmComposer } from './dmComposer';
import { DmHeader } from './dmHeader';
import { DmMessageList } from './dmMessages';
import { FriendsView } from './friendsView';
import { callTime, dmAvatarMember, dmMembersOf, dmTitle } from './shared';

const NO_ROOM: { userId: string; muted: boolean; deafened: boolean }[] = [];

/** The right-hand side when a conversation is open. */
export function DmView() {
  const view = useApp((state) => state.view);
  const dmId = useApp((state) => state.activeDmId);
  const dm = useApp((state) => dmById(state, state.activeDmId));

  if (view === 'friends') return <FriendsView />;

  if (!dm || !dmId) {
    return (
      <div className="flex h-full items-center justify-center bg-ink-800">
        <EmptyState
          icon={<MessageSquarePlus size={30} />}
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
  const inCall = voice.channelId === `dm:${dmId}`;
  // The room list is the source of truth for who has joined. `voice.peers` is
  // only the snapshot from the first join and never gains a late answer.
  const roomMembers = useApp((state) => state.voiceRooms[`dm:${dmId}`] ?? NO_ROOM);
  const answered = roomMembers.some((entry) => entry.userId !== selfId);

  const [tick, setTick] = useState(Date.now());
  const [dialing, setDialing] = useState(false);
  const joinedRinging = useRef(false);

  // The ring and the missed-call timer are global (see callRinger.tsx), so a
  // call rings even when another conversation or a server is on screen.

  useEffect(() => {
    if (!inCall) return;
    joinedRinging.current = true;
    const timer = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [inCall]);

  // An ignore or a server-side end takes the call away before an answer. Do
  // not leave the ringing bar waiting for the 60-second timeout.
  useEffect(() => {
    if (dialing && joinedRinging.current && !inCall) {
      joinedRinging.current = false;
      setDialing(false);
    }
  }, [dialing, inCall]);

  // The ringing bar stays until someone joins. Joining the room alone is not
  // an answer, and the ICE wait before `connecting` is not a failure.
  useEffect(() => {
    if (dialing && answered) setDialing(false);
  }, [dialing, answered]);

  // A blocked microphone sets an error. Only that, or the timeout below, ends
  // the ringing state early; a slow ICE lookup must not cancel the call.
  useEffect(() => {
    if (voice.error) setDialing(false);
  }, [voice.error]);

  useEffect(() => {
    if (!dialing) return;
    const timer = window.setTimeout(() => {
      const room = store.get().voiceRooms[`dm:${dmId}`] ?? [];
      const stillRinging = !room.some((entry) => entry.userId !== selfId);
      if (stillRinging) {
        setDialing(false);
        leaveVoice();
        toast(
          isGroup ? 'No one answered the group call.' : `${peer?.displayName ?? 'They'} did not answer.`,
          'info',
        );
      }
    }, 60_000);
    return () => window.clearTimeout(timer);
  }, [dialing, dmId, isGroup, peer?.displayName, selfId]);

  // The ring card and its 45-second timer belong to a call that is not joined.
  // Clear both the moment this call connects, so a late timer cannot hang up.
  useEffect(() => {
    if (inCall) dismissDmCall(dmId);
  }, [inCall, dmId]);

  function toggleCall() {
    if (dialing || inCall) {
      setDialing(false);
      leaveVoice();
      return;
    }
    joinedRinging.current = false;
    setDialing(true);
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
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <DmHeader
        dm={dm}
        status={status}
        lastSeen={lastSeen}
        stale={lastSeenStale}
        inCall={inCall || dialing}
        onToggleCall={toggleCall}
      />

      {incomingCall && !inCall ? (
        <IncomingCall
          call={incomingCall}
          isGroup={isGroup}
          groupTitle={title}
          onJoin={() => void joinVoice(`dm:${dmId}`)}
          onIgnore={() => {
            dismissDmCall(dmId);
            if (!isGroup) void api.declineCall(dmId);
          }}
        />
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
          connecting={dialing || voice.connecting}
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
            setDialing(false);
            leaveVoice();
          }}
        />
      ) : null}

      {inCall ? <DmScreens members={members} selfId={selfId} group={isGroup} /> : null}

      <DmComposer dmId={dmId} dm={dm} />
    </div>
  );
}
