import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Settings2 } from 'lucide-react';
import { useDialogFocus } from '../lib/dialogFocus';
import {
  cameraDeviceId,
  cameraFacingMode,
  cameraMirror,
  flipCamera,
  setCameraDevice,
  setCameraMirror,
} from '../lib/voice';

function CameraDialog({
  left,
  top,
  width,
  onClose,
  children,
}: {
  left: number;
  top: number;
  width: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, { onEscape: onClose });
  return (
    <div
      ref={ref}
      className="fixed z-[76] rounded-lg border border-ink-600 bg-ink-800 p-3 shadow-panel"
      style={{ left, top, width }}
      role="dialog"
      aria-modal="true"
      aria-label="Camera options"
      tabIndex={-1}
    >
      {children}
    </div>
  );
}

/**
 * A small menu beside the camera button: pick a camera, swap the front and
 * back camera on a phone, and turn the mirror on or off. The choice is kept on
 * this device. The menu opens on the page itself, so a scrolling window or a
 * short hangout dialog cannot cut it off.
 */
export function CameraMenu() {
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [device, setDevice] = useState(cameraDeviceId());
  const [mirrored, setMirrored] = useState(cameraMirror());
  const touch = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const scan = () => {
      void navigator.mediaDevices
        ?.enumerateDevices()
        .then((list) => {
          if (alive) setDevices(list.filter((entry) => entry.kind === 'videoinput'));
        })
        .catch(() => undefined);
    };
    scan();
    navigator.mediaDevices?.addEventListener?.('devicechange', scan);
    return () => {
      alive = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', scan);
    };
  }, [open]);

  function toggle(event: React.MouseEvent<HTMLButtonElement>) {
    setDevice(cameraDeviceId());
    setMirrored(cameraMirror());
    if (!open) setRect(event.currentTarget.getBoundingClientRect());
    setOpen((value) => !value);
  }

  const width = 256;
  const spaceBelow = rect ? window.innerHeight - rect.bottom : 0;
  const left = rect ? Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) : 8;
  const top = rect ? (spaceBelow > 300 ? rect.bottom + 6 : Math.max(8, rect.top - 292)) : 8;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={toggle}
        title="Camera options"
        aria-label="Camera options"
        aria-expanded={open}
        className={`rounded-lg p-1.5 transition ${
          open ? 'bg-ink-700 text-white' : 'text-slate-400 hover:bg-ink-700 hover:text-white'
        }`}
      >
        <Settings2 size={15} />
      </button>
      {open && rect
        ? createPortal(
            <>
              <div className="fixed inset-0 z-[75]" onClick={() => setOpen(false)} />
              <CameraDialog
                left={left}
                top={top}
                width={width}
                onClose={() => setOpen(false)}
              >
                <p className="text-xs font-semibold text-slate-200">Camera</p>
                <label className="mt-2 block">
                  <span className="mb-1 block text-[10px] uppercase tracking-wide text-slate-500">
                    Device
                  </span>
                  <select
                    value={device}
                    onChange={(event) => {
                      setDevice(event.target.value);
                      setCameraDevice(event.target.value);
                    }}
                    className="w-full rounded-lg border border-ink-600 bg-ink-900 px-2 py-1.5 text-xs text-slate-200 focus:outline-none"
                  >
                    <option value="">Default camera</option>
                    {devices.map((entry, index) => (
                      <option key={entry.deviceId || `camera-${index}`} value={entry.deviceId}>
                        {entry.label || `Camera ${index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
                {touch ? (
                  <button
                    type="button"
                    onClick={() => void flipCamera()}
                    className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-ink-600 px-2 py-1.5 text-xs text-slate-200 transition hover:border-ink-500 hover:text-white"
                  >
                    <RefreshCw size={12} />
                    Use the {cameraFacingMode() === 'user' ? 'back' : 'front'} camera
                  </button>
                ) : null}
                <label className="mt-3 flex items-center justify-between gap-2 text-xs text-slate-300">
                  <span>Mirror my picture</span>
                  <input
                    type="checkbox"
                    checked={mirrored}
                    onChange={(event) => {
                      setMirrored(event.target.checked);
                      setCameraMirror(event.target.checked);
                    }}
                    className="h-4 w-4 accent-tide-400"
                  />
                </label>
                <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
                  The mirror changes only how you see yourself.
                </p>
              </CameraDialog>
            </>,
            document.body,
          )
        : null}
    </div>
  );
}
