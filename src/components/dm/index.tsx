import { useEffect, useRef, useState } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { dismissDmCall, dmById, store, useApp } from '../../lib/store';
import { joinVoice, leaveVoice } from '../../lib/socket';
import {
  isScreenSharing,
  setMuted,
  startScreenShare,
  stopScreenShare,
} from '../../lib/voice';
import { loadDmMessages, markDmRead } from '../../lib/chat';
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

  function toggleCall() {
    if (inCall) {
      leaveVoice();
      return;
    }
    void joinVoice(`dm:${dmId}`);
  }

  // A shared screen appears and disappears on its own; the title updates with it.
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
          onIgnore={() => dismissDmCall(dmId)}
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
