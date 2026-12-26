/**
 * Desktop and browser notices for calls and messages that arrive while the tab
 * or the app window is out of sight. The switch lives in User settings.
 */
import { enablePush, pushSupported } from './push.ts';

const KEY = 'cove.notify';

type NoticeKind = 'call' | 'message';

type NoticeOptions = {
  force?: boolean;
  kind?: NoticeKind;
  tag?: string;
  ring?: boolean;
  onAccept?: () => void;
  onDecline?: () => void;
};

type DesktopNotice = {
  id: string;
  title: string;
  body: string;
  kind?: NoticeKind;
  tag?: string;
  ring?: boolean;
};

type DesktopBridge = {
  version?: string;
  platform?: string;
  ringsCalls?: boolean;
  notify?: (notice: DesktopNotice) => Promise<boolean> | boolean;
  onNoticeClick?: (callback: (id: string) => void) => (() => void) | void;
  onNoticeAction?:
    | ((callback: (id: string, action: string) => void) => (() => void) | void)
    | undefined;
};

function desktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as Window & { coveDesktop?: DesktopBridge }).coveDesktop;
  return bridge && typeof bridge.notify === 'function' ? bridge : null;
}

function read(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

let enabled = read();

export function notifyEnabled(): boolean {
  return enabled;
}

/** True when the Windows shell rings calls in its own popup window. */
export function desktopRingsCalls(): boolean {
  return desktopBridge()?.ringsCalls === true;
}

// The page ringtone is the fallback when the shell cannot open its call popup.
// Failures are kept per call, so one failed popup never silences another call.
const desktopCallFailed = new Set<string>();
const desktopCallAttempts = new Map<string, number>();
const desktopCallListeners = new Set<() => void>();

function desktopCallChanged() {
  for (const listener of [...desktopCallListeners]) {
    try {
      listener();
    } catch {
      /* a listener that is gone must not block the others */
    }
  }
}

/** True while the latest desktop notice for this call tag was accepted by the shell. */
export function desktopCallRings(tag = ''): boolean {
  return tag ? !desktopCallFailed.has(tag) : desktopCallFailed.size === 0;
}

/** Lets the call ringer switch to its own ringtone when the popup fails. */
export function subscribeDesktopCallRing(listener: () => void): () => void {
  desktopCallListeners.add(listener);
  return () => {
    desktopCallListeners.delete(listener);
  };
}

export function setNotifyEnabled(next: boolean) {
  enabled = next;
  try {
    localStorage.setItem(KEY, next ? 'on' : 'off');
  } catch {
    /* private mode: the choice lasts for this visit */
  }
}

function supported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

let closedPushTried = false;

// Once the browser allows notices, also save a push subscription. That is
// what reaches the device after the tab or browser is closed. An explicit
// opt-out from the settings switch is respected by enablePush.
function armClosedPush() {
  if (closedPushTried || !enabled || desktopBridge() || !supported() || !pushSupported()) return;
  try {
    if (Notification.permission !== 'granted') return;
  } catch {
    return;
  }
  closedPushTried = true;
  void enablePush({ auto: true }).catch(() => undefined);
}

/** Asks the browser once, from a click, so no prompt appears without warning. */
export function askNotifyPermission() {
  if (!enabled || !supported() || desktopBridge()) return;
  try {
    if (Notification.permission === 'default') {
      void Notification.requestPermission()
        .then(() => armClosedPush())
        .catch(() => undefined);
    } else if (Notification.permission === 'granted') {
      armClosedPush();
    }
  } catch {
    /* some browsers refuse without a gesture; the switch just stays quiet */
  }
}

/**
 * Browsers only show the notice prompt from a click or a key press, and only
 * ask once. Arm that ask for the first gesture after sign-in, so calls and
 * messages can reach the person when the tab is in the background. The
 * Windows shell uses its own notification channel and needs no prompt.
 */
let promptArmed = false;
export function armNotifyPrompt() {
  if (promptArmed || typeof window === 'undefined') return;
  if (!enabled || desktopBridge() || !supported()) return;
  try {
    if (Notification.permission === 'denied') return;
  } catch {
    return;
  }
  promptArmed = true;
  const ask = () => {
    window.removeEventListener('pointerdown', ask, true);
    window.removeEventListener('keydown', ask, true);
    if (!enabled) return;
    try {
      if (Notification.permission === 'default') askNotifyPermission();
      else if (Notification.permission === 'granted') armClosedPush();
    } catch {
      /* the permission state is not readable in this browser */
    }
  };
  window.addEventListener('pointerdown', ask, { capture: true, passive: true });
  window.addEventListener('keydown', ask, true);
}

function looking(): boolean {
  if (typeof document === 'undefined') return true;
  return !document.hidden && document.hasFocus();
}

// Notices sent through the Windows shell keep their click action here until
// the main process reports a click with the same id.
const desktopActions = new Map<
  string,
  { run?: () => void; accept?: () => void; decline?: () => void; timer: number }
>();
let noticeSeq = 0;
let desktopClicksBound = false;

function runDesktopAction(id: string, kind: string) {
  const key = String(id);
  const entry = desktopActions.get(key);
  if (!entry) return;
  desktopActions.delete(key);
  window.clearTimeout(entry.timer);
  try {
    if (kind !== 'decline') window.focus();
    if (kind === 'accept') (entry.accept || entry.run)?.();
    else if (kind === 'decline') (entry.decline || entry.run)?.();
    else entry.run?.();
  } catch {
    /* the window may be gone */
  }
}

function bindDesktopClicks(bridge: DesktopBridge) {
  if (desktopClicksBound) return;
  if (typeof bridge.onNoticeClick !== 'function' && typeof bridge.onNoticeAction !== 'function') {
    return;
  }
  desktopClicksBound = true;
  try {
    if (typeof bridge.onNoticeClick === 'function') {
      bridge.onNoticeClick((id) => runDesktopAction(id, 'open'));
    }
  } catch {
    /* an older shell has no click channel */
  }
  try {
    if (typeof bridge.onNoticeAction === 'function') {
      bridge.onNoticeAction((id, action) => runDesktopAction(id, String(action || 'open')));
    }
  } catch {
    /* an older shell has no action channel */
  }
}

function desktopNotice(
  bridge: DesktopBridge,
  title: string,
  body: string,
  onClick: (() => void) | undefined,
  options: NoticeOptions,
): boolean {
  if (!bridge.notify) return false;
  const id = `n${Date.now().toString(36)}-${++noticeSeq}`;
  if (onClick || options.onAccept || options.onDecline) {
    bindDesktopClicks(bridge);
    const timer = window.setTimeout(() => desktopActions.delete(id), 5 * 60_000);
    desktopActions.set(id, {
      run: onClick,
      accept: options.onAccept,
      decline: options.onDecline,
      timer,
    });
  }
  const callKey =
    options.kind === 'call' ? String(options.tag || id).slice(0, 80) : '';
  const callAttempt = callKey ? (desktopCallAttempts.get(callKey) ?? 0) + 1 : 0;
  if (callKey) {
    desktopCallAttempts.set(callKey, callAttempt);
    // A new ring for the same call gets a fresh chance to use the shell popup,
    // even if the earlier popup for it failed.
    if (desktopCallFailed.delete(callKey)) desktopCallChanged();
  }
  const markFailed = () => {
    if (!callKey || desktopCallAttempts.get(callKey) !== callAttempt) return;
    if (desktopCallFailed.has(callKey)) return;
    desktopCallFailed.add(callKey);
    desktopCallChanged();
  };
  try {
    const result = bridge.notify({
      id,
      title: title.slice(0, 120),
      body: body.slice(0, 120),
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.tag ? { tag: options.tag.slice(0, 80) } : {}),
      ...(typeof options.ring === 'boolean' ? { ring: options.ring } : {}),
    });
    if (result === false) {
      markFailed();
      return false;
    }
    if (result && typeof (result as Promise<boolean>).then === 'function') {
      // A shell without notice support falls back to the page notice below.
      const failed = () => {
        // A late answer for a popup that a newer ring already replaced is ignored.
        if (callKey && desktopCallAttempts.get(callKey) !== callAttempt) return;
        markFailed();
        webNotice(title, body, onClick, options.force === true);
      };
      void (result as Promise<boolean>).then((shown) => {
        if (!shown) failed();
      }, failed);
    }
    return true;
  } catch {
    markFailed();
    return false;
  }
}

function webNotice(title: string, body: string, onClick?: () => void, force = false) {
  if (!enabled || (!force && looking()) || !supported()) return;
  try {
    if (Notification.permission !== 'granted') return;
    const notice = new Notification(title, {
      body: body.slice(0, 120),
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: `cove:${title}:${body.slice(0, 24)}`,
      silent: false,
    });
    notice.onclick = () => {
      try {
        window.focus();
        onClick?.();
      } catch {
        /* the window may be gone */
      }
      notice.close();
    };
  } catch {
    /* notices are a bonus, never a failure */
  }
}

/**
 * Shows a notice when the window is not looking. A click brings the window
 * forward and runs the given action, for example opening the right chat.
 * The Windows shell uses the main-process notification: current Electron
 * versions no longer show page notifications on Windows.
 */
export function showNotice(
  title: string,
  body: string,
  onClick?: () => void,
  options: NoticeOptions = {},
) {
  if (!enabled || (!options.force && looking())) return;
  const bridge = desktopBridge();
  if (bridge && desktopNotice(bridge, title, body, onClick, options)) return;
  webNotice(title, body, onClick, options.force === true);
}

/** Cuts a message for a one-line notice. */
export function short(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
