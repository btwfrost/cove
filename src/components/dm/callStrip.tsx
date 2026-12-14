import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Maximize2, Mic, MicOff, MonitorUp, PhoneOff, Video, VideoOff } from 'lucide-react';
import {
  cameraFeeds,
  camerasVersion,
  screenShares,
  screensVersion,
  subscribeCameras,
  subscribeScreens,
} from '../../lib/voice';
import type { User } from '../../lib/types';
import { Avatar } from '../ui';

export type IncomingCallInfo = {
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  avatarColor: string;
  at: number;
};

/** The ring at the top of the thread when the other person calls. */
export function IncomingCall({
  call,
  onJoin,
  onIgnore,
}: {
  call: IncomingCallInfo;
  onJoin: () => void;
  onIgnore: () => void;
}) {
  return (
    <div className="mx-3 mt-3 flex items-center gap-3 rounded-2xl border border-tide-500/40 bg-tide-500/10 px-3 py-2.5 sm:mx-5">
      <Avatar name={call.displayName} color={call.avatarColor} size={34} src={call.avatarUrl} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-tide-100">{call.displayName} is calling</p>
        <p className="text-[11px] text-tide-200/70">One to one voice call</p>
      </div>
      <button
        type="button"
        onClick={onJoin}
        className="rounded-lg bg-tide-400 px-3 py-1.5 text-xs font-semibold text-ink-900 transition hover:bg-tide-300"
      >
        Join
      </button>
      <button
        type="button"
        onClick={onIgnore}
        className="rounded-lg border border-ink-600 px-3 py-1.5 text-xs text-slate-300 transition hover:text-white"
      >
        Ignore
      </button>
    </div>
  );
}

/** The bar that shows a live call: time, mute, share screen, hang up. */
export function CallBar({
  peer,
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
  peer: User;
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
  return (
    <div className="mx-3 mb-1 flex items-center gap-2 rounded-xl border border-tide-500/30 bg-tide-500/[0.07] px-3 py-2 sm:mx-5">
      <Avatar
        name={peer.displayName}
        color={peer.avatarColor}
        size={26}
        src={peer.avatarUrl}
        speaking={speaking && !muted}
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-semibold text-tide-100">
          {connecting ? `Calling ${peer.displayName}…` : `In a call with ${peer.displayName}`}
        </p>
        <p className="text-[10px] text-slate-400">{connecting ? 'Ringing…' : seconds}</p>
      </div>
      <button
        type="button"
        onClick={onMute}
        title={muted ? 'Unmute' : 'Mute'}
        className={`rounded-lg p-1.5 transition ${
          muted ? 'text-amber-300 hover:bg-ink-700' : 'text-slate-400 hover:bg-ink-700'
        }`}
      >
        {muted ? <MicOff size={15} /> : <Mic size={15} />}
      </button>
      <button
        type="button"
        onClick={onShare}
        disabled={connecting && !sharing}
        title={sharing ? 'Stop sharing' : 'Share screen'}
        aria-label={sharing ? 'Stop sharing' : 'Share screen'}
        aria-pressed={sharing}
        className={`rounded-lg p-1.5 transition disabled:cursor-not-allowed disabled:opacity-40 ${
          sharing ? 'bg-tide-500/20 text-tide-200' : 'text-slate-400 hover:bg-ink-700'
        }`}
      >
        <MonitorUp size={15} />
      </button>
      <button
        type="button"
        onClick={onCamera}
        disabled={!onCamera || (connecting && !camera)}
        title={camera ? 'Turn the camera off' : 'Turn the camera on'}
        aria-label={camera ? 'Turn the camera off' : 'Turn the camera on'}
        aria-pressed={camera}
        className={`rounded-lg p-1.5 transition disabled:cursor-not-allowed disabled:opacity-40 ${
          camera ? 'bg-tide-500/20 text-tide-200' : 'text-slate-400 hover:bg-ink-700'
        }`}
      >
        {camera ? <VideoOff size={15} /> : <Video size={15} />}
      </button>
      <button
        type="button"
        onClick={onLeave}
        title="Leave call"
        className="rounded-lg bg-rose-500/90 p-1.5 text-white transition hover:bg-rose-500"
      >
        <PhoneOff size={15} />
      </button>
    </div>
  );
}

/** Every screen and every camera on show in this one to one call. */
export function DmScreens() {
  const version = useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  void version;
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);
  const shares = screenShares();
  const feeds = cameraFeeds();
  if (!shares.length && !feeds.length) return null;
  return (
    <div className="mx-3 mb-1 space-y-2 sm:mx-5">
      {feeds.map((feed) => (
        <div
          key={`camera-${feed.userId}`}
          className="overflow-hidden rounded-xl border border-ink-700 bg-black"
        >
          <div className="flex items-center gap-2 px-2 py-1">
            <Video size={11} className="text-tide-300" />
            <p className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
              {feed.local ? 'Your camera' : 'Their camera'}
            </p>
            <span className="flex items-center gap-1 text-[10px] font-semibold tracking-wide text-tide-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-tide-400" />
              LIVE
            </span>
          </div>
          <video
            autoPlay
            playsInline
            muted
            className={`max-h-[320px] w-full bg-black object-cover ${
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
        <ScreenCard key={share.userId} share={share} />
      ))}
    </div>
  );
}

function ScreenCard({ share }: { share: ReturnType<typeof screenShares>[number] }) {
  const box = useRef<HTMLDivElement>(null);

  function toggleFullscreen() {
    const node = box.current;
    if (!node) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void node.requestFullscreen?.().catch(() => undefined);
  }

  return (
    <div
      ref={box}
      className="overflow-hidden rounded-xl border border-ink-700 bg-black [&:fullscreen_video]:max-h-[calc(100vh-2.5rem)]"
    >
      <div className="flex items-center gap-2 px-2 py-1">
        <p className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
          {share.local ? 'You are sharing your screen' : 'Their screen'}
        </p>
        <span className="flex items-center gap-1 text-[10px] font-semibold tracking-wide text-rose-300">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-400" />
          LIVE
        </span>
        <button
          type="button"
          onClick={toggleFullscreen}
          title="Full screen"
          aria-label="Full screen"
          className="rounded p-1 text-slate-400 transition hover:bg-ink-700 hover:text-white"
        >
          <Maximize2 size={13} />
        </button>
      </div>
      <ScreenVideo stream={share.stream} />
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
