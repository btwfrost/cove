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
import { LiveEq } from '../liveEq';
import { callTime, dmAvatarMember, dmTitle } from './shared';

const NO_ROOM: { userId: string; muted: boolean; deafened: boolean }[] = [];
const round =
  'flex h-10 w-10 items-center justify-center rounded-xl transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70';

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
  const live = speaking && !voice.muted && !voice.deafened;
  const nameFor = (userId: string) =>
    dm.members?.find((member) => member.id === userId)?.displayName ??
    (!isGroup ? dm.peer?.displayName : null);

  return (
    <div data-dm-call-dock className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] right-4 z-[60] w-[min(330px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-white/10 bg-[#111318]/95 shadow-[0_24px_60px_-24px_rgba(0,0,0,0.95)] backdrop-blur-xl md:bottom-4">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_10%_0%,rgba(16,185,129,0.2),transparent_45%),radial-gradient(circle_at_90%_100%,rgba(99,102,241,0.24),transparent_52%)]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-10 -top-16 h-36 w-36 animate-call-drift rounded-full bg-indigo-500/20 blur-3xl"
      />

      <div className="relative flex items-center justify-between gap-2 px-3.5 pt-3 text-[9px] font-bold uppercase tracking-[0.16em]">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 backdrop-blur ${
            ringing
              ? 'border-amber-300/25 bg-amber-400/10 text-amber-200'
              : 'border-emerald-300/20 bg-emerald-400/10 text-emerald-300'
          }`}
        >
          {ringing ? (
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-300" />
          ) : (
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.9)]" />
          )}
          {ringing ? 'Calling' : 'Voice Connected'}
        </span>
        <span className="inline-flex items-center gap-1.5 text-slate-400">
          {isGroup ? 'Group call' : 'Direct call'}
          {!ringing ? (
            <LiveEq active={live} bars={3} tone={live ? 'bg-emerald-300' : 'bg-slate-500'} />
          ) : null}
        </span>
      </div>

      <button
        type="button"
        onClick={() => {
          store.set({ view: 'dms' });
          setActiveDm(dmId);
        }}
        className="relative flex w-full items-center gap-3 px-3.5 py-3 text-left transition hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60"
        title="Open this conversation"
      >
        <span className="relative flex h-12 w-12 shrink-0 items-center justify-center">
          {ringing ? (
            <span className="absolute inset-0 animate-ping rounded-full bg-amber-300/15" />
          ) : null}
          <span
            className={`relative rounded-full p-[2px] ${
              live
                ? 'bg-gradient-to-br from-emerald-300 via-teal-400 to-indigo-500'
                : ringing
                  ? 'bg-gradient-to-br from-amber-300/80 to-orange-400/40'
                  : 'bg-white/10'
            }`}
          >
            <span className="block rounded-full bg-[#111318] p-[2px]">
              <Avatar
                name={isGroup ? title : (face?.displayName ?? callName)}
                color={face?.avatarColor ?? '#5865f2'}
                size={42}
                src={isGroup ? null : (face?.avatarUrl ?? null)}
                speaking={live}
              />
            </span>
          </span>
          {voice.muted ? (
            <span className="absolute -bottom-0.5 -right-0.5 flex h-5 w-5 items-center justify-center rounded-full border-2 border-[#111318] bg-amber-400 text-[#1a1300]">
              <MicOff size={10} />
            </span>
          ) : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-bold tracking-tight text-white">
            {heading}
          </span>
          <span className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
            {ringing ? (
              <span className="inline-flex items-center gap-1 text-amber-200">
                <span className="h-1 w-1 animate-pulse rounded-full bg-amber-300" />
                Ringing…
              </span>
            ) : (
              <span className="tabular-nums text-slate-200">
                {callTime(voice.connectedAt ? now - voice.connectedAt : 0)}
              </span>
            )}
            {' · '}
            {isGroup ? 'Group call' : 'Direct message'}
            {!ringing && !isGroup && face ? <CallQualityDot peerId={face.id} /> : null}
          </span>
        </span>
      </button>

      <div className="relative flex items-center justify-center border-t border-white/[0.06] bg-black/25 px-3 py-2.5 backdrop-blur">
        <div className="flex items-center gap-1.5 rounded-2xl border border-white/10 bg-[#1a1d24]/85 p-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.05),0_10px_24px_-16px_rgba(0,0,0,0.9)]">
          <button
            type="button"
            onClick={() => setMuted(!voice.muted)}
            title={voice.muted ? 'Unmute' : 'Mute'}
            aria-label={voice.muted ? 'Unmute' : 'Mute'}
            className={`${round} ${
              voice.muted || voice.deafened
                ? 'bg-amber-400/15 text-amber-300 ring-1 ring-inset ring-amber-300/30 hover:bg-amber-400/25'
                : 'bg-white/[0.06] text-slate-100 hover:bg-white/[0.12]'
            }`}
          >
            {voice.muted || voice.deafened ? <MicOff size={17} /> : <Mic size={17} />}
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
            aria-pressed={sharing}
            className={`${round} ${
              sharing
                ? 'bg-emerald-400/15 text-emerald-300 ring-1 ring-inset ring-emerald-300/30 hover:bg-emerald-400/25'
                : 'bg-white/[0.06] text-slate-100 hover:bg-white/[0.12]'
            }`}
          >
            <MonitorUp size={17} />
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
            aria-pressed={camera}
            className={`${round} ${
              camera
                ? 'bg-emerald-400/15 text-emerald-300 ring-1 ring-inset ring-emerald-300/30 hover:bg-emerald-400/25'
                : 'bg-white/[0.06] text-slate-100 hover:bg-white/[0.12]'
            }`}
          >
            {camera ? <VideoOff size={17} /> : <Video size={17} />}
          </button>
          <span aria-hidden="true" className="mx-0.5 h-7 w-px bg-white/10" />
          <button
            type="button"
            onClick={() => leaveVoice()}
            title="Leave call"
            aria-label="Leave call"
            className={`${round} border border-white/10 bg-gradient-to-b from-[#f0474c] to-[#c92a30] text-white shadow-[0_8px_20px_-8px_rgba(218,55,60,0.9)] hover:brightness-110`}
          >
            <PhoneOff size={17} />
          </button>
        </div>
      </div>

      {feeds.length > 0 || shares.length > 0 ? (
        <div className="relative max-h-[42vh] space-y-2 overflow-y-auto border-t border-white/[0.06] bg-black/20 p-2">
          {feeds.map((feed) => (
            <div
              key={`camera-${feed.userId}`}
              className="overflow-hidden rounded-xl border border-white/10 bg-black"
            >
              <div className="flex items-center gap-1.5 border-b border-white/[0.06] bg-[#14171d]/90 px-2 py-1.5 text-[10px] text-slate-300">
                <Video size={11} className="text-tide-300" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {feed.local
                    ? 'Your camera'
                    : nameFor(feed.userId)
                      ? `${nameFor(feed.userId)}'s camera`
                      : 'Their camera'}
                </span>
                <span className="flex items-center gap-1 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-rose-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-400" />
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
              className="rounded-xl border border-white/10 bg-black"
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
