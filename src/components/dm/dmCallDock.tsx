import { useEffect, useState, useSyncExternalStore } from 'react';
import { Mic, MicOff, MonitorUp, PhoneOff, Video, VideoOff } from 'lucide-react';
import { setActiveDm, store, useApp } from '../../lib/store';
import { leaveVoice } from '../../lib/socket';
import {
  cameraFeeds,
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
} from '../../lib/voice';
import { Avatar } from '../ui';
import { ScreenCard } from '../screenCard';
import { CallQualityDot } from '../callQuality';
import { callTime, dmAvatarMember, dmTitle } from './shared';

const NO_ROOM: { userId: string; muted: boolean; deafened: boolean }[] = [];

/**
 * Keeps a call in sight when the conversation is not on screen, in the same
 * Discord-style voice panel as the thread. The thread shows its own call
 * stage, so this card stays away there.
 */
export function DmCallDock() {
  const voice = useApp((state) => state.voice);
  const view = useApp((state) => state.view);
  const activeDmId = useApp((state) => state.activeDmId);
  const dms = useApp((state) => state.dms);
  const selfId = useApp((state) => state.user?.id);
  const [now, setNow] = useState(Date.now());
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);

  const dmId = voice.channelId?.startsWith('dm:') ? voice.channelId.slice(3) : null;
  const dm = dmId ? dms.find((entry) => entry.dm.id === dmId)?.dm : undefined;
  const isGroup = Boolean(dm?.isGroup);
  const title = dm ? dmTitle(dm, selfId) : '';
  const face = dm ? (isGroup ? dmAvatarMember(dm, selfId) : dm.peer) : null;
  const room = useApp((state) => (dmId ? (state.voiceRooms[`dm:${dmId}`] ?? NO_ROOM) : NO_ROOM));
  const inItsThread = view === 'dms' && activeDmId === dmId;
  // Only the person who started the call is ringing, and only until the other
  // side joins. A person left alone in the room is still in the call.
  const ringing =
    Boolean(dmId) &&
    (voice.connecting ||
      (voice.dialingDmId === dmId && !room.some((entry) => entry.userId !== selfId)));

  useEffect(() => {
    if (!dmId || inItsThread) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [dmId, inItsThread]);

  if (!dmId || !dm || inItsThread) return null;

  const shares = screenShares();
  const feeds = cameraFeeds();
  const sharing = isScreenSharing();
  const camera = isCameraOn();
  const canShare = Boolean(voice.channelId) && !voice.connecting;
  const callName = isGroup ? title : (dm.peer?.displayName ?? 'Direct message');
  const heading = ringing
    ? `Calling ${callName}…`
    : isGroup
      ? `In ${callName} call`
      : `In a call with ${callName}`;
  const speaking = isGroup
    ? room.some((entry) => entry.userId !== selfId && Boolean(voice.speaking[entry.userId]))
    : Boolean(face && voice.speaking[face.id]);
  const nameFor = (userId: string) =>
    dm.members?.find((member) => member.id === userId)?.displayName ??
    (!isGroup ? dm.peer?.displayName : null);
  const round =
    'flex h-9 w-9 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <div className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] right-4 z-[60] w-[min(320px,calc(100vw-2rem))] overflow-hidden rounded-xl border border-white/10 bg-[#232428]/95 shadow-panel backdrop-blur md:bottom-4">
      <div className="flex items-center gap-2 bg-[#1e1f22]/90 px-3 py-2 text-[11px] font-bold uppercase tracking-[0.12em] text-emerald-400">
        <span
          className={`h-2 w-2 rounded-full bg-emerald-400 ${ringing ? 'animate-pulse' : ''}`}
        />
        {ringing ? 'Calling' : 'Voice Connected'}
      </div>
      <button
        type="button"
        onClick={() => {
          store.set({ view: 'dms' });
          setActiveDm(dmId);
        }}
        className="flex w-full items-center gap-3 px-3 py-3 text-left transition hover:bg-white/[0.03]"
        title="Open this conversation"
      >
        <span
          className={`relative shrink-0 rounded-full ring-2 ring-offset-2 ring-offset-[#232428] ${
            speaking && !voice.muted ? 'ring-emerald-400' : 'ring-white/10'
          }`}
        >
          <Avatar
            name={isGroup ? title : (face?.displayName ?? callName)}
            color={face?.avatarColor ?? '#5865f2'}
            size={42}
            src={isGroup ? null : (face?.avatarUrl ?? null)}
            speaking={speaking}
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-bold text-white">{heading}</span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-400">
            {ringing ? 'Ringing…' : callTime(voice.connectedAt ? now - voice.connectedAt : 0)}
            {' · '}
            {isGroup ? 'Group call' : 'Direct message'}
            {!ringing && !isGroup && face ? <CallQualityDot peerId={face.id} /> : null}
          </span>
        </span>
      </button>

      <div className="flex items-center justify-center gap-2 border-t border-white/[0.06] bg-black/20 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setMuted(!voice.muted)}
          title={voice.muted ? 'Unmute' : 'Mute'}
          aria-label={voice.muted ? 'Unmute' : 'Mute'}
          className={`${round} ${
            voice.muted || voice.deafened
              ? 'bg-amber-400/15 text-amber-300 hover:bg-amber-400/25'
              : 'bg-[#2b2d31] text-slate-100 hover:bg-[#383a40]'
          }`}
        >
          {voice.muted || voice.deafened ? <MicOff size={16} /> : <Mic size={16} />}
        </button>
        <button
          type="button"
          onClick={() => {
            if (sharing) void stopScreenShare();
            else if (canShare) void startScreenShare();
          }}
          disabled={!canShare && !sharing}
          title={sharing ? 'Stop sharing' : 'Share screen'}
          aria-label={sharing ? 'Stop sharing' : 'Share screen'}
          className={`${round} ${
            sharing
              ? 'bg-emerald-500/20 text-emerald-300'
              : 'bg-[#2b2d31] text-slate-100 hover:bg-[#383a40]'
          }`}
        >
          <MonitorUp size={16} />
        </button>
        <button
          type="button"
          onClick={() => {
            if (camera) void stopCamera();
            else void startCamera();
          }}
          disabled={voice.connecting && !camera}
          title={camera ? 'Turn the camera off' : 'Turn the camera on'}
          aria-label={camera ? 'Turn the camera off' : 'Turn the camera on'}
          className={`${round} ${
            camera
              ? 'bg-emerald-500/20 text-emerald-300'
              : 'bg-[#2b2d31] text-slate-100 hover:bg-[#383a40]'
          }`}
        >
          {camera ? <VideoOff size={16} /> : <Video size={16} />}
        </button>
        <button
          type="button"
          onClick={() => leaveVoice()}
          title="Leave call"
          aria-label="Leave call"
          className={`${round} bg-[#da373c] text-white hover:bg-[#a12828]`}
        >
          <PhoneOff size={16} />
        </button>
      </div>

      {feeds.length > 0 || shares.length > 0 ? (
        <div className="max-h-[42vh] space-y-2 overflow-y-auto border-t border-white/5 p-2">
          {feeds.map((feed) => (
            <div
              key={`camera-${feed.userId}`}
              className="overflow-hidden rounded-lg border border-ink-700 bg-black"
            >
              <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] text-slate-400">
                <Video size={11} className="text-tide-300" />
                <span className="truncate">
                  {feed.local
                    ? 'Your camera'
                    : nameFor(feed.userId)
                      ? `${nameFor(feed.userId)}'s camera`
                      : 'Their camera'}
                </span>
                <span className="ml-auto flex items-center gap-1 font-semibold text-tide-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tide-400" />
                  LIVE
                </span>
              </div>
              <video
                autoPlay
                playsInline
                muted
                className={`max-h-[30vh] w-full bg-black object-cover ${
                  feed.local ? '[transform:scaleX(-1)]' : ''
                }`}
                ref={(element) => {
                  if (!element) return;
                  if (element.srcObject !== feed.stream) element.srcObject = feed.stream;
                  void element.play().catch(() => undefined);
                }}
              />
            </div>
          ))}
          {shares.map((share) => (
            <ScreenCard
              key={share.userId}
              stream={share.stream}
              title={
                share.local
                  ? 'Your screen'
                  : nameFor(share.userId)
                    ? `${nameFor(share.userId)}'s screen`
                    : 'Their screen'
              }
              local={share.local}
              maxHeight="max-h-[30vh]"
              className="rounded-lg border border-ink-700 bg-black"
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
