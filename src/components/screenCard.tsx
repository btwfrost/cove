import { useEffect, useRef } from 'react';
import { Maximize2, MonitorUp } from 'lucide-react';

/**
 * One shared screen, framed the same way wherever it shows: a server stage, a
 * hangout, a direct call, the small call dock or the floating picture window.
 * Each place keeps its own size and corner shape through `maxHeight` and
 * `className`. The picture is muted unless the caller says otherwise, because
 * the hidden player already owns the sound.
 */
export function ScreenCard({
  stream,
  title,
  local,
  controls = false,
  muted,
  maxHeight = 'max-h-[320px]',
  fullscreen = false,
  className = 'rounded-lg border border-ink-700 bg-black',
}: {
  stream: MediaStream;
  /** The name line above the picture. */
  title: string;
  /** A share from this browser. It is muted, like every screen picture. */
  local: boolean;
  /** Native play, volume and fullscreen controls under the picture. */
  controls?: boolean;
  /** Overrides the mute rule for a place with its own sound path. */
  muted?: boolean;
  /** Tailwind max-height class, so each place keeps its own size. */
  maxHeight?: string;
  /** Show the full screen button. */
  fullscreen?: boolean;
  /** Border, background and corner classes for this place. */
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const node = video.current;
    if (!node) return;
    if (node.srcObject !== stream) node.srcObject = stream;
    void node.play().catch(() => undefined);
  }, [stream]);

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
      className={`overflow-hidden ${className} ${
        fullscreen ? '[&:fullscreen_video]:max-h-[calc(100vh-2.5rem)]' : ''
      }`}
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-slate-400">
        <MonitorUp size={12} className="shrink-0 text-tide-300" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="flex shrink-0 items-center gap-1 font-semibold tracking-wide text-rose-300">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-400" />
          LIVE
        </span>
        {fullscreen ? (
          <button
            type="button"
            onClick={toggleFullscreen}
            title="Full screen"
            aria-label="Full screen"
            className="shrink-0 rounded p-0.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
          >
            <Maximize2 size={13} />
          </button>
        ) : null}
      </div>
      <video
        ref={video}
        autoPlay
        playsInline
        controls={controls}
        muted={muted ?? local}
        title={title}
        className={`${maxHeight} w-full bg-black object-contain`}
      />
    </div>
  );
}
