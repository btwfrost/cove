/**
 * One owner for appearance persistence.
 *
 * It paints and caches the choice for the first frame, applies the account
 * value from bootstrap, migrates an uploaded account background, and serializes
 * the API writes so fast theme clicks cannot arrive out of order.
 */
import { api } from './api';
import {
  DEFAULT_APPEARANCE,
  allowedIconTheme,
  allowedTheme,
  clampDim,
  iconPalette,
  safeBackgroundUrl,
  type Appearance,
} from './theme';

const STORAGE_KEY = 'cove-appearance-v1';

let saveQueue: Promise<void> = Promise.resolve();
let lastTrayIcon = '';

type TrayBridge = { setTrayIcon?: (theme: string) => Promise<unknown> | unknown };

/** Keep the Windows tray icon in step with the chosen Cove mark. */
function syncTrayIcon(theme: string) {
  if (typeof window === 'undefined') return;
  const bridge = (window as Window & { coveDesktop?: TrayBridge }).coveDesktop;
  if (!bridge || typeof bridge.setTrayIcon !== 'function') return;
  if (lastTrayIcon === theme) return;
  lastTrayIcon = theme;
  try {
    const pending = bridge.setTrayIcon(theme);
    if (pending && typeof (pending as Promise<unknown>).then === 'function') {
      (pending as Promise<unknown>)
        .then((ok) => {
          if (ok === false && lastTrayIcon === theme) lastTrayIcon = '';
        })
        .catch(() => {
          if (lastTrayIcon === theme) lastTrayIcon = '';
        });
    }
  } catch {
    lastTrayIcon = '';
  }
}

export function readAppearance(): Appearance {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    const parsed = JSON.parse(raw) as Partial<Appearance>;
    return {
      theme: allowedTheme(parsed.theme),
      icon: allowedIconTheme(parsed.icon),
      customUrl: safeBackgroundUrl(String(parsed.customUrl ?? '')) ?? '',
      dim: clampDim(parsed.dim, DEFAULT_APPEARANCE.dim),
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

/** Paint the choice. Called before React starts and after every change. */
export function applyAppearance(value: Appearance = readAppearance()) {
  if (typeof document === 'undefined') return;
  const body = document.body;
  const root = document.documentElement;
  if (!body || !root) return;

  body.dataset.coveTheme = value.theme;
  const iconTheme = allowedIconTheme(value.icon) ?? value.theme;
  const icon = iconPalette(value.theme, value.icon);
  body.dataset.coveIcon = iconTheme;
  syncTrayIcon(iconTheme);
  root.style.setProperty('--cove-icon-from', icon.from);
  root.style.setProperty('--cove-icon-mid', icon.mid);
  root.style.setProperty('--cove-icon-to', icon.to);
  root.style.setProperty('--cove-icon-ink', icon.ink);
  root.style.setProperty('--cove-icon-tick', icon.tick);
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')) {
    link.href = `/icon-themes/${iconTheme}.svg?v=1`;
  }
  const picture = safeBackgroundUrl(value.customUrl);
  if (picture) {
    root.style.setProperty('--cove-custom-bg', `url("${picture}")`);
    body.dataset.coveBg = 'custom';
  } else {
    root.style.removeProperty('--cove-custom-bg');
    delete body.dataset.coveBg;
  }
  root.style.setProperty('--cove-bg-dim', String(clampDim(value.dim) / 100));
}

export function saveAppearance(value: Appearance) {
  applyAppearance(value);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // A full or blocked storage must not stop the theme from changing.
  }
}

/** Apply the account copy from bootstrap; a new account gets the default. */
export function applyAccountAppearance(appearance: Appearance | null | undefined) {
  saveAppearance(appearance ?? { ...DEFAULT_APPEARANCE });
}

/** Save locally, then send one serialized write per account appearance. */
export function saveAccountAppearance(next: Appearance): Promise<void> {
  saveAppearance(next);
  const snapshot = { ...next, icon: allowedIconTheme(next.icon) };
  const request = saveQueue
    .catch(() => undefined)
    .then(async () => {
      await api.saveAppearance(snapshot);
    });
  saveQueue = request.catch(() => undefined);
  return request;
}

/** An uploaded background follows the account without replacing a chosen link. */
export function syncBackgroundFromUser(backgroundUrl: string | null | undefined) {
  if (!backgroundUrl) return;
  const current = readAppearance();
  if (!current.customUrl || current.customUrl.startsWith('/api/media/')) {
    if (current.customUrl !== backgroundUrl) {
      saveAppearance({ ...current, customUrl: backgroundUrl });
    }
  }
}
