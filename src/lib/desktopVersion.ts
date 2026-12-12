import { useApp } from './store';

/**
 * The Windows shell exposes its version on `window.coveDesktop`. The login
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

/** True when this window belongs to the desktop shell, even if version is unknown. */
export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as Window & { coveDesktop?: unknown }).coveDesktop);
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

/** The desktop build in this window, when a newer one is on offer. */
export function useDesktopOutdated(): { current: string; latest: string } | null {
  const latest = useApp((state) => state.desktopVersion);
  const minimum = useApp((state) => state.desktopMinimum);
  const serverSaysOld = useApp((state) => state.desktopOutdated);
  const current = desktopBuild();
  const target = latest || minimum;
  if (!target) return null;
  if (serverSaysOld) return { current: current ?? 'older', latest: target };
  // A current shell with no usable version is only flagged once a build newer
  // than the login minimum exists. This avoids warning 1.0.11 users about 1.0.11.
  if (!current) {
    if (isDesktopShell() && versionOlder(minimum, latest)) return { current: 'older', latest: target };
    return null;
  }
  return versionOlder(current, target) ? { current, latest: target } : null;
}
