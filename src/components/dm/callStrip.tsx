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
import { LiveEq } from '../liveEq';
import { useDialogFocus } from '../../lib/dialogFocus';

export type IncomingCallInfo = {
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  avatarColor: string;
  at: number;
};

const round =
  'flex h-11 w-11 items-center justify-center rounded-xl transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70';

/** The ring card at the top of the thread. */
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
      className="relative mx-3 mt-3 shrink-0 overflow-hidden rounded-2xl border border-emerald-300/15 bg-[#12151b] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.95)] outline-none sm:mx-5"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_0%_0%,rgba(16,185,129,0.24),transparent_45%),radial-gradient(circle_at_100%_100%,rgba(99,102,241,0.2),transparent_50%)]"
      />
      <div className="relative flex items-center gap-3 p-3 sm:gap-3.5 sm:p-4">
        <span className="relative flex h-16 w-16 shrink-0 items-center justify-center">
          <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/20" />
          <span className="absolute -inset-1 rounded-full border border-emerald-300/20" />
          <span className="relative rounded-full bg-gradient-to-br from-emerald-300 via-teal-400 to-indigo-500 p-[2px]">
            <span className="block rounded-full bg-[#12151b] p-[2px]">
              <Avatar
                name={call.displayName}
                color={call.avatarColor}
                size={50}
                src={call.avatarUrl}
              />
            </span>
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.16em] text-emerald-300">
            <LiveEq active bars={3} tone="bg-emerald-300" />
            Incoming call
          </p>
          <p className="mt-1 truncate text-[16px] font-bold tracking-tight text-white">
            {call.displayName} is calling
          </p>
          <p className="truncate text-xs text-slate-400">
            {isGroup ? `Group call${groupTitle ? ` · ${groupTitle}` : ''}` : 'One to one voice call'}
          </p>
        </div>
        <span className="hidden shrink-0 rounded-full border border-white/10 bg-black/25 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-300 sm:inline-flex">
          {isGroup ? 'Group' : 'Direct'}
        </span>
      </div>
      <div className="relative flex items-center gap-2 border-t border-white/[0.06] bg-black/25 px-3 py-2.5 backdrop-blur sm:px-4">
        <button
          type="button"
          onClick={onIgnore}
          title="Decline"
          aria-label="Decline"
          className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-white/10 bg-gradient-to-b from-[#e24046] to-[#c22c31] px-3 py-2 text-sm font-semibold text-white shadow-[0_10px_24px_-12px_rgba(218,55,60,0.9)] transition hover:brightness-110 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <PhoneOff size={16} /> Decline
        </button>
        <button
          ref={acceptRef}
          type="button"
          onClick={onJoin}
          title="Accept"
          aria-label="Accept"
          className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-white/10 bg-gradient-to-b from-[#2f9e5b] to-[#1f7a44] px-3 py-2 text-sm font-semibold text-white shadow-[0_10px_24px_-12px_rgba(36,128,70,0.9)] transition hover:brightness-110 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <Phone size={16} /> Accept
        </button>
      </div>
    </div>
  );
}

/** The in-call stage: avatar glow, status, timer and a compact control dock. */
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
  const live = speaking && !muted;
  return (
    <div
      data-call-bar
      className="relative mx-3 mb-2 shrink-0 overflow-hidden rounded-2xl border border-white/10 bg-[#111318] shadow-[0_24px_60px_-30px_rgba(0,0,0,0.95)] sm:mx-5"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_12%_0%,rgba(16,185,129,0.24),transparent_46%),radial-gradient(circle_at_88%_110%,rgba(99,102,241,0.28),transparent_52%)]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-8 -top-16 h-36 w-36 animate-call-drift rounded-full bg-indigo-500/20 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-20 left-1/4 h-32 w-32 animate-call-drift rounded-full bg-emerald-500/15 blur-3xl [animation-delay:-4s]"
      />

      <div className="relative flex items-center justify-between gap-2 px-3.5 pt-3">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-[0.16em] backdrop-blur ${
            connecting
              ? 'border-amber-300/25 bg-amber-400/10 text-amber-200'
              : 'border-emerald-300/20 bg-emerald-400/10 text-emerald-300'
          }`}
        >
          {connecting ? (
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-300" />
          ) : (
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.9)]" />
          )}
          {connecting ? 'Calling' : 'Voice connected'}
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-black/25 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-300">
          {isGroup ? 'Group call' : 'Direct call'}
          {!connecting ? (
            <LiveEq active={live} bars={3} tone={live ? 'bg-emerald-300' : 'bg-slate-500'} />
          ) : null}
        </span>
      </div>

      <div className="relative flex items-center gap-3.5 px-3.5 pb-3 pt-2.5">
        <span className="relative flex h-[60px] w-[60px] shrink-0 items-center justify-center">
          {connecting ? (
            <span className="absolute -inset-1 animate-ping rounded-full bg-amber-300/20" />
          ) : live ? (
            <span className="absolute -inset-2 animate-pulse rounded-full bg-emerald-400/20 blur-[3px]" />
          ) : null}
          <span
            className={`relative rounded-full p-[2px] ${
              live
                ? 'bg-gradient-to-br from-emerald-300 via-teal-400 to-indigo-500'
                : connecting
                  ? 'bg-gradient-to-br from-amber-300/80 to-orange-400/40'
                  : 'bg-white/10'
            }`}
          >
            <span className="block rounded-full bg-[#111318] p-[2px]">
              <Avatar
                name={label}
                color={peer?.avatarColor ?? groupColor ?? '#5865f2'}
                size={50}
                src={peer?.avatarUrl ?? null}
                speaking={live}
              />
            </span>
          </span>
          {muted ? (
            <span className="absolute -bottom-0.5 -right-0.5 flex h-5 w-5 items-center justify-center rounded-full border-2 border-[#111318] bg-amber-400 text-[#1a1300]">
              <MicOff size={11} />
            </span>
          ) : null}
        </span>

        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-bold tracking-tight text-white">{heading}</p>
          <p className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
            {connecting ? (
              <>
                <span className="inline-flex items-center gap-1 text-amber-200">
                  <span className="h-1 w-1 animate-pulse rounded-full bg-amber-300" />
                  Ringing…
                </span>
                <span className="text-slate-600">·</span>
                <span className="truncate">
                  {isGroup ? 'Waiting for someone to join' : 'Waiting for an answer'}
                </span>
              </>
            ) : (
              <>
                <span className="tabular-nums text-slate-200">{seconds}</span>
                <span className="text-slate-600">·</span>
                <span>{isGroup ? 'Group call' : 'Direct call'}</span>
                {peer ? <CallQualityDot peerId={peer.id} /> : null}
              </>
            )}
          </p>
        </div>
      </div>

      <div className="relative flex items-center justify-center border-t border-white/[0.06] bg-black/25 px-3 py-3 backdrop-blur">
        <div className="flex items-center gap-1.5 rounded-2xl border border-white/10 bg-[#1a1d24]/85 p-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.05),0_10px_24px_-16px_rgba(0,0,0,0.9)]">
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
            aria-label={muted ? 'Unmute' : 'Mute'}
            className={`${round} ${
              muted
                ? 'bg-amber-400/15 text-amber-300 ring-1 ring-inset ring-amber-300/30 hover:bg-amber-400/25'
                : 'bg-white/[0.06] text-slate-100 hover:bg-white/[0.12]'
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
                ? 'bg-emerald-400/15 text-emerald-300 ring-1 ring-inset ring-emerald-300/30 hover:bg-emerald-400/25'
                : 'bg-white/[0.06] text-slate-100 hover:bg-white/[0.12]'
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
                ? 'bg-emerald-400/15 text-emerald-300 ring-1 ring-inset ring-emerald-300/30 hover:bg-emerald-400/25'
                : 'bg-white/[0.06] text-slate-100 hover:bg-white/[0.12]'
            }`}
          >
            {camera ? <VideoOff size={19} /> : <Video size={19} />}
          </button>
          {onCamera ? <CameraMenu /> : null}
          <span aria-hidden="true" className="mx-0.5 h-7 w-px bg-white/10" />
          <button
            type="button"
            onClick={onLeave}
            title="Leave call"
            aria-label="Leave call"
            className={`${round} border border-white/10 bg-gradient-to-b from-[#f0474c] to-[#c92a30] text-white shadow-[0_8px_20px_-8px_rgba(218,55,60,0.9)] hover:brightness-110`}
          >
            <PhoneOff size={19} />
          </button>
        </div>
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
          className="overflow-hidden rounded-2xl border border-white/10 bg-black shadow-[0_18px_40px_-24px_rgba(0,0,0,0.9)]"
        >
          <div className="flex items-center gap-2 border-b border-white/[0.06] bg-[#14171d]/90 px-2.5 py-1.5 backdrop-blur">
            <Video size={11} className="text-tide-300" />
            <p className="min-w-0 flex-1 truncate text-[11px] font-medium text-slate-300">
              {feed.local
                ? 'Your camera'
                : nameOf(feed.userId)
                  ? `${nameOf(feed.userId)}'s camera`
                  : 'Their camera'}
            </p>
            <span className="flex items-center gap-1 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-rose-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-400" />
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
