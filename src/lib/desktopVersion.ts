import { useEffect, useState } from 'react';
import { useApp } from './store';

/**
 * The Windows shells expose their version on `window.coveDesktop`. The login
 * request also carries `CoveDesktop/<version>` in its user agent. Older shells
 * may report 1.0.0 when they have no build argument, so that value is treated
 * as unknown rather than as a real, very old app.
 */
export function desktopBuild(): string | null {
  if (typeof window !== 'undefined') {
    const bridge = (window as Window & { coveDesktop?: { version?: string } }).coveDesktop;
    const version = bridge?.version;
    if (version && /^\d+(?:\.\d+){1,3}$/.test(version) && version !== '1.0.0') return version;
  }
  if (typeof navigator === 'undefined') return null;
  const match = /CoveDesktop\/(\d+(?:\.\d+){1,3})/.exec(navigator.userAgent);
  return match ? match[1] : null;
}

/** True when this window belongs to a desktop shell, even if version is unknown. */
export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as Window & { coveDesktop?: unknown }).coveDesktop);
}

/** True when this window is the Rust Preview shell, which exposes Tauri internals. */
export function isRustDesktopShell(): boolean {
  if (typeof window === 'undefined') return false;
  const scope = window as Window & { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown };
  return Boolean(scope.__TAURI_INTERNALS__ || scope.__TAURI__);
}

/** Numeric compare, so 1.0.9 is older than 1.0.11. */
export function versionOlder(given: string, than: string): boolean {
  const left = given.split('.').map(Number);
  const right = than.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

type RawUpdateState = { ready?: unknown; version?: unknown } | null | undefined;

type DesktopUpdateBridge = {
  updateState?: () => Promise<RawUpdateState> | RawUpdateState;
  restartToUpdate?: () => Promise<unknown> | unknown;
};

function desktopUpdateBridge(): DesktopUpdateBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as Window & { coveDesktop?: DesktopUpdateBridge }).coveDesktop;
  if (
    !bridge ||
    typeof bridge.updateState !== 'function' ||
    typeof bridge.restartToUpdate !== 'function'
  ) {
    return null;
  }
  return bridge;
}

function validVersion(value: unknown): string | null {
  return typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value) ? value : null;
}

/** True when the shell can report and install an update already on disk. */
export function hasDesktopUpdateBridge(): boolean {
  return desktopUpdateBridge() !== null;
}

/** The shell's staged update, if it has finished downloading one. */
export async function desktopUpdateState(): Promise<{ ready: boolean; version: string | null }> {
  const bridge = desktopUpdateBridge();
  if (!bridge?.updateState) return { ready: false, version: null };
  try {
    const state = await bridge.updateState();
    const version = validVersion(state?.version);
    return { ready: Boolean(state?.ready && version), version };
  } catch {
    return { ready: false, version: null };
  }
}

/** Ask the shell to install its staged update and open the new build. */
export async function restartDesktopToUpdate(): Promise<boolean> {
  const bridge = desktopUpdateBridge();
  if (!bridge?.restartToUpdate) return false;
  try {
    return (await bridge.restartToUpdate()) === true;
  } catch {
    return false;
  }
}

/** The build in this window, its channel's newest build and download page. */
export function useDesktopOutdated(): {
  current: string;
  latest: string;
  downloadUrl: string;
} | null {
  const latestDesktop = useApp((state) => state.desktopVersion);
  const latestRust = useApp((state) => state.rustDesktopVersion);
  const minimum = useApp((state) => state.desktopMinimum);
  const serverOutdated = useApp((state) => state.desktopOutdated);
  const rustDownload = useApp((state) => state.rustDownloadUrl);
  const rust = isRustDesktopShell();
  const latest = rust ? latestRust : latestDesktop;
  const target = rust ? latest : latest || minimum;
  if (!target) return null;
  const current = desktopBuild();
  // Rust Preview is the default download. The standard Electron shell keeps
  // its own installer link so an outdated window updates to the same app.
  const downloadUrl = rust ? rustDownload || '/download/rust' : '/download/standard';
  if (!rust && serverOutdated) return { current: current ?? 'older', latest: target, downloadUrl };
  // A current shell with no usable version is only flagged once a build newer
  // than the login minimum exists. This avoids warning 1.0.11 users about 1.0.11.
  if (!current) {
    if (!rust && isDesktopShell() && versionOlder(minimum, latest)) {
      return { current: 'older', latest: target, downloadUrl };
    }
    return null;
  }
  return versionOlder(current, target) ? { current, latest: target, downloadUrl } : null;
}

export type DesktopUpdateNotice = { current: string; latest: string } | null;

/**
 * The in-app update bar waits for the native updater to finish its background
 * download. Then it offers a restart only. Older shells have no update bridge;
 * their own native dialog handles the update, so no download link is shown.
 */
export function useDesktopUpdateReady(): DesktopUpdateNotice {
  const outdated = useDesktopOutdated();
  const native = hasDesktopUpdateBridge();
  const [ready, setReady] = useState<string | null>(null);

  useEffect(() => {
    if (!native) return;
    let stopped = false;
    const check = async () => {
      const state = await desktopUpdateState();
      if (stopped) return;
      setReady(state.ready ? state.version : null);
    };
    void check();
    const timer = window.setInterval(() => void check(), 3000);
    const focused = () => void check();
    window.addEventListener('focus', focused);
    document.addEventListener('visibilitychange', focused);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', focused);
      document.removeEventListener('visibilitychange', focused);
    };
  }, [native]);

  const current = outdated?.current ?? desktopBuild();
  if (!native || !ready || !current) return null;
  if (current !== 'older' && !versionOlder(current, ready)) return null;
  return { current, latest: ready };
}
