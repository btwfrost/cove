/**
 * One camera or screen picture. Audio comes from the hidden call player, so
 * this element stays muted. A mirror flips only the viewer's own camera.
 */
export function VideoSurface({
  stream,
  muted,
  mirror,
  className = '',
}: {
  stream: MediaStream;
  muted: boolean;
  mirror: boolean;
  className?: string;
}) {
  return (
    <video
      autoPlay
      playsInline
      muted={muted}
      className={`bg-black object-cover ${mirror ? '[transform:scaleX(-1)]' : ''} ${className}`}
      ref={(element) => {
        if (!element) return;
        if (element.srcObject !== stream) element.srcObject = stream;
        void element.play().catch(() => undefined);
      }}
    />
  );
}
