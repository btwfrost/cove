import { useRef, useSyncExternalStore } from 'react';
import {
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneOff,
  Video,
  VideoOff,
} from 'lucide-react';
import {
  cameraFeeds,
  cameraMirror,
  camerasVersion,
  holdToTalkEnabled,
  screenShares,
  screensVersion,
  setPushToTalk,
  subscribeCameras,
  subscribeScreens,
} from '../../lib/voice';
import type { User } from '../../lib/types';
import { Avatar } from '../ui';
import { CameraMenu } from '../cameraMenu';
import { VideoSurface } from '../videoSurface';
import { ScreenCard } from '../screenCard';
import { CallQualityDot } from '../callQuality';
import { useDialogFocus } from '../../lib/dialogFocus';

export type IncomingCallInfo = {
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  avatarColor: string;
  at: number;
};

/** The Discord-style ring card at the top of the thread. */
export function IncomingCall({
  call,
  isGroup = false,
  groupTitle,
  onJoin,
  onIgnore,
}: {
  call: IncomingCallInfo;
  isGroup?: boolean;
  groupTitle?: string;
  onJoin: () => void;
  onIgnore: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(dialogRef, {
    onEscape: onIgnore,
    initialFocus: () => acceptRef.current,
  });
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-label={`Incoming call from ${call.displayName}`}
      data-call-incoming
      className="mx-3 mt-3 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-[#232428] shadow-panel outline-none sm:mx-5"
    >
      <div className="flex items-center gap-3 bg-gradient-to-r from-emerald-500/15 via-transparent to-transparent p-3 sm:p-4">
        <span className="relative flex h-12 w-12 shrink-0 items-center justify-center sm:h-14 sm:w-14">
          <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/25" />
          <span className="relative rounded-full ring-2 ring-emerald-400 ring-offset-2 ring-offset-[#232428]">
            <Avatar
              name={call.displayName}
              color={call.avatarColor}
              size={48}
              src={call.avatarUrl}
            />
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.16em] text-emerald-400">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            Incoming call
          </p>
          <p className="mt-0.5 truncate text-[15px] font-bold text-white">
            {call.displayName} is calling
          </p>
          <p className="truncate text-xs text-slate-400">
            {isGroup ? `Group call${groupTitle ? ` · ${groupTitle}` : ''}` : 'One to one voice call'}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-white/5 bg-black/20 px-3 py-2.5 sm:px-4">
        <button
          type="button"
          onClick={onIgnore}
          title="Decline"
          aria-label="Decline"
          className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-[#da373c] px-3 py-2 text-sm font-semibold text-white transition hover:bg-[#a12828] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <PhoneOff size={16} /> Decline
        </button>
        <button
          ref={acceptRef}
          type="button"
          onClick={onJoin}
          title="Accept"
          aria-label="Accept"
          className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-[#248046] px-3 py-2 text-sm font-semibold text-white transition hover:bg-[#1a6334] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <Phone size={16} /> Accept
        </button>
      </div>
    </div>
  );
}

/** The Discord-style call stage: avatar, status, timer and round controls. */
export function CallBar({
  peer,
  groupTitle,
  groupColor,
  muted,
  speaking = false,
  sharing,
  camera = false,
  seconds,
  connecting = false,
  onMute,
  onShare,
  onCamera,
  onLeave,
}: {
  peer?: User | null;
  groupTitle?: string;
  groupColor?: string;
  muted: boolean;
  speaking?: boolean;
  sharing: boolean;
  camera?: boolean;
  seconds: string;
  connecting?: boolean;
  onMute: () => void;
  onShare: () => void;
  onCamera?: () => void;
  onLeave: () => void;
}) {
  const isGroup = !peer;
  const label = peer ? peer.displayName : groupTitle?.trim() || 'Group';
  const heading = connecting
    ? `Calling ${label}…`
    : isGroup
      ? `In ${label} call`
      : `In a call with ${peer?.displayName ?? label}`;
  const round =
    'flex h-11 w-11 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40';
  return (
    <div
      data-call-bar
      className="mx-3 mb-2 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-[#1e2024] shadow-panel sm:mx-5"
    >
      <div className="flex items-center gap-3 px-3.5 pb-2.5 pt-3 text-left">
        <span className="relative flex shrink-0 items-center justify-center">
          {connecting ? (
            <span className="absolute -inset-1.5 animate-ping rounded-full bg-emerald-400/20" />
          ) : null}
          <span
            className={`relative rounded-full ring-2 ring-offset-2 ring-offset-[#1e2024] ${
              speaking && !muted
                ? 'ring-emerald-400'
                : connecting
                  ? 'ring-emerald-400/70'
                  : 'ring-white/10'
            }`}
          >
            <Avatar
              name={label}
              color={peer?.avatarColor ?? groupColor ?? '#5865f2'}
              size={44}
              src={peer?.avatarUrl ?? null}
              speaking={speaking && !muted}
            />
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-[0.14em] ${
              connecting
                ? 'bg-amber-400/10 text-amber-300'
                : 'bg-emerald-500/15 text-emerald-400'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connecting ? 'animate-pulse bg-amber-300' : 'bg-emerald-400'
              }`}
            />
            {connecting ? 'Calling' : 'Voice connected'}
          </span>
          <p className="mt-1 truncate text-sm font-bold text-white">{heading}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-400">
            {connecting ? 'Ringing…' : seconds}
            {connecting || !peer ? null : <CallQualityDot peerId={peer.id} />}
            {!connecting && isGroup ? <span>· Group call</span> : null}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 border-t border-white/[0.06] bg-black/25 px-3 py-2.5">
        <button
          type="button"
          onClick={() => {
            if (!holdToTalkEnabled()) onMute();
          }}
          onPointerDown={(event) => {
            if (!holdToTalkEnabled()) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            setPushToTalk(true);
          }}
          onPointerUp={() => setPushToTalk(false)}
          onPointerLeave={() => setPushToTalk(false)}
          title={muted ? 'Unmute' : 'Mute'}
          className={`${round} ${
            muted
              ? 'bg-amber-400/15 text-amber-300 hover:bg-amber-400/25'
              : 'bg-[#2b2d31] text-slate-100 hover:bg-[#383a40]'
          }`}
        >
          {muted ? <MicOff size={19} /> : <Mic size={19} />}
        </button>
        <button
          type="button"
          onClick={onShare}
          disabled={connecting && !sharing}
          title={sharing ? 'Stop sharing' : 'Share screen'}
          aria-label={sharing ? 'Stop sharing' : 'Share screen'}
          aria-pressed={sharing}
          className={`${round} ${
            sharing
              ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
              : 'bg-[#2b2d31] text-slate-100 hover:bg-[#383a40]'
          }`}
        >
          <MonitorUp size={19} />
        </button>
        <button
          type="button"
          onClick={onCamera}
          disabled={!onCamera || (connecting && !camera)}
          title={camera ? 'Turn the camera off' : 'Turn the camera on'}
          aria-label={camera ? 'Turn the camera off' : 'Turn the camera on'}
          aria-pressed={camera}
          className={`${round} ${
            camera
              ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
              : 'bg-[#2b2d31] text-slate-100 hover:bg-[#383a40]'
          }`}
        >
          {camera ? <VideoOff size={19} /> : <Video size={19} />}
        </button>
        {onCamera ? <CameraMenu /> : null}
        <button
          type="button"
          onClick={onLeave}
          title="Leave call"
          aria-label="Leave call"
          className={`${round} bg-[#da373c] text-white hover:bg-[#a12828]`}
        >
          <PhoneOff size={19} />
        </button>
      </div>
    </div>
  );
}

/** Every screen and every camera on show in this call. */
export function DmScreens({
  members,
  selfId,
  group = false,
}: { members?: User[]; selfId?: string | null; group?: boolean } = {}) {
  const version = useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  void version;
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);
  const shares = screenShares();
  const feeds = cameraFeeds();
  if (!shares.length && !feeds.length) return null;
  const nameOf = (userId: string) => {
    if (!group || userId === selfId) return null;
    return members?.find((member) => member.id === userId)?.displayName ?? null;
  };
  return (
    <div className="mx-3 mb-1 min-h-0 max-h-[34vh] space-y-2 overflow-y-auto sm:mx-5">
      {feeds.map((feed) => (
        <div
          key={`camera-${feed.userId}`}
          className="overflow-hidden rounded-xl border border-white/10 bg-black"
        >
          <div className="flex items-center gap-2 px-2 py-1">
            <Video size={11} className="text-tide-300" />
            <p className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
              {feed.local
                ? 'Your camera'
                : nameOf(feed.userId)
                  ? `${nameOf(feed.userId)}'s camera`
                  : 'Their camera'}
            </p>
            <span className="flex items-center gap-1 text-[10px] font-semibold tracking-wide text-tide-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tide-400" />
              LIVE
            </span>
          </div>
          <VideoSurface
            stream={feed.stream}
            muted
            mirror={feed.local && cameraMirror()}
            className="max-h-[320px] w-full"
          />
        </div>
      ))}
      {shares.map((share) => (
        <ScreenCard
          key={share.userId}
          stream={share.stream}
          title={
            share.local
              ? 'You are sharing your screen'
              : nameOf(share.userId)
                ? `${nameOf(share.userId)}'s screen`
                : 'Their screen'
          }
          local={share.local}
          muted
          maxHeight="max-h-[320px]"
          fullscreen
        />
      ))}
    </div>
  );
}
