import { useEffect, useState } from 'react';

/**
 * The Windows shells expose their version on `window.coveDesktop`. The login
 * request also carries `CoveDesktop/<version>` in its user agent. Older shells
 * may report 1.0.0 when they have no build argument, so that value is treated
 * as unknown rather than as a real, very old app.
 */
function desktopBuild(): string | null {
  if (typeof window !== 'undefined') {
    const bridge = (window as Window & { coveDesktop?: { version?: string } }).coveDesktop;
    const version = bridge?.version;
    if (version && /^\d+(?:\.\d+){1,3}$/.test(version) && version !== '1.0.0') return version;
  }
  if (typeof navigator === 'undefined') return null;
  const match = /CoveDesktop\/(\d+(?:\.\d+){1,3})/.exec(navigator.userAgent);
  return match ? match[1] : null;
}

/** Numeric compare, so 1.0.9 is older than 1.0.11. */
function versionOlder(given: string, than: string): boolean {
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
  onUpdateReady?: (callback: (version: string) => void) => (() => void) | void;
  onShowUpdate?: (callback: () => void) => (() => void) | void;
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

/** The shell's staged update version, if it has finished downloading one. */
async function desktopUpdateState(): Promise<string | null> {
  const bridge = desktopUpdateBridge();
  if (!bridge?.updateState) return null;
  try {
    const state = await bridge.updateState();
    return state?.ready === true ? validVersion(state.version) : null;
  } catch {
    return null;
  }
}

let restarting = false;

/** The shell asks the page to show the ready bar again after a manual check. */
export function onShowDesktopUpdate(callback: () => void): () => void {
  const bridge = desktopUpdateBridge();
  if (typeof bridge?.onShowUpdate !== 'function') return () => {};
  try {
    const off = bridge.onShowUpdate(callback);
    return typeof off === 'function' ? off : () => {};
  } catch {
    return () => {};
  }
}

/** Ask the shell to install its staged update and open the new build. */
export async function restartDesktopToUpdate(): Promise<boolean> {
  const bridge = desktopUpdateBridge();
  if (restarting || !bridge?.restartToUpdate) return false;
  restarting = true;
  try {
    if ((await bridge.restartToUpdate()) === true) {
      // If the shell fails to close, let the button work again.
      setTimeout(() => {
        restarting = false;
      }, 15000);
      return true;
    }
  } catch {
    // A failed call leaves the button ready to try again.
  }
  restarting = false;
  return false;
}

export type DesktopUpdateNotice = { current: string; latest: string } | null;

/**
 * The in-app update bar waits for the native updater to finish its background
 * download. Then it offers a restart only. Older shells have no update bridge;
 * their own native dialog handles the update, so no download link is shown.
 */
export function useDesktopUpdateReady(): DesktopUpdateNotice {
  const native = Boolean(desktopUpdateBridge());
  const [ready, setReady] = useState<string | null>(null);

  useEffect(() => {
    if (!native) return;
    let stopped = false;
    const apply = (version: string | null) => {
      if (!stopped) setReady(validVersion(version) ?? null);
    };
    const check = async () => {
      if (document.visibilityState === 'hidden') return;
      apply(await desktopUpdateState());
    };
    const bridge = desktopUpdateBridge();
    let off: (() => void) | void;
    try {
      off = bridge?.onUpdateReady?.((version) => apply(version));
    } catch {
      off = undefined;
    }
    void check();
    // The shell pushes a ready event at once; the slow poll is only a fallback.
    const timer = window.setInterval(check, 15_000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      stopped = true;
      if (typeof off === 'function') off();
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [native]);

  const current = desktopBuild();
  if (!native || !ready || !current || !versionOlder(current, ready)) return null;
  return { current, latest: ready };
}
