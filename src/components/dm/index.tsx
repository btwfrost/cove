import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { dismissDmCall, dmById, store, useApp } from '../../lib/store';
import { joinVoice, leaveVoice } from '../../lib/socket';
import {
  isScreenSharing,
  screensVersion,
  setMuted,
  startScreenShare,
  stopScreenShare,
  subscribeScreens,
} from '../../lib/voice';
import { loadDmMessages, markDmRead } from '../../lib/chat';
import { api } from '../../lib/api';
import type { User } from '../../lib/types';
import { Button, EmptyState } from '../ui';
import { CallBar, DmScreens, IncomingCall } from './callStrip';
import { DmComposer } from './dmComposer';
import { DmHeader } from './dmHeader';
import { DmMessageList } from './dmMessages';
import { FriendsView } from './friendsView';
import { callTime } from './shared';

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

function DmThread({ dmId, peer }: { dmId: string; peer: User }) {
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

  const status = useApp((state) => state.presence[peer.id] ?? peer.status);
  const lastSeen = useApp((state) => state.lastSeenAt[peer.id]);
  const lastSeenStale = useApp((state) => Boolean(state.presenceStale[peer.id]));
  const voice = useApp((state) => state.voice);
  const incomingCall = useApp((state) => state.dmCalls[dmId] ?? null);
  const inCall = voice.channelId === `dm:${dmId}`;

  const [tick, setTick] = useState(Date.now());
  const startedAt = useRef<number | null>(null);

  // The ring and the missed-call timer are global (see callRinger.tsx), so a
  // call rings even when another conversation or a server is on screen.

  useEffect(() => {
    if (inCall) {
      if (!startedAt.current) startedAt.current = Date.now();
      const timer = window.setInterval(() => setTick(Date.now()), 1000);
      return () => window.clearInterval(timer);
    }
    startedAt.current = null;
    return;
  }, [inCall]);

  // The ring card and its 45-second timer belong to a call that is not joined.
  // Clear both the moment this call connects, so a late timer cannot hang up.
  useEffect(() => {
    if (inCall) dismissDmCall(dmId);
  }, [inCall, dmId]);

  function toggleCall() {
    if (inCall) {
      leaveVoice();
      return;
    }
    void joinVoice(`dm:${dmId}`);
  }

  // A shared screen appears and disappears on its own; subscribe so the share
  // button and the video card update without a second state change.
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  const sharing = isScreenSharing();

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-ink-800">
      <DmHeader
        peer={peer}
        status={status}
        lastSeen={lastSeen}
        stale={lastSeenStale}
        inCall={inCall}
        onToggleCall={toggleCall}
      />

      {incomingCall && !inCall ? (
        <IncomingCall
          call={incomingCall}
          onJoin={() => void joinVoice(`dm:${dmId}`)}
          onIgnore={() => {
            dismissDmCall(dmId);
            void api.declineCall(dmId);
          }}
        />
      ) : null}

      <DmMessageList dmId={dmId} peer={peer} />

      {inCall ? (
        <CallBar
          peer={peer}
          muted={voice.muted}
          speaking={Boolean(voice.speaking[peer.id])}
          sharing={sharing}
          seconds={callTime(voice.connecting ? 0 : tick - (startedAt.current ?? tick))}
          onMute={() => setMuted(!voice.muted)}
          onShare={() => {
            if (sharing) void stopScreenShare();
            else void startScreenShare();
          }}
          onLeave={leaveVoice}
        />
      ) : null}

      {inCall ? <DmScreens /> : null}

      <DmComposer dmId={dmId} peer={peer} />
    </div>
  );
}
