/**
 * Desktop and browser notices for calls and messages that arrive while the tab
 * or the app window is out of sight. The switch lives in User settings.
 */
const KEY = 'cove.notify';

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

/** Asks the browser once, from a click, so no prompt appears without warning. */
export function askNotifyPermission() {
  if (!supported()) return;
  try {
    if (Notification.permission === 'default') void Notification.requestPermission();
  } catch {
    /* some browsers refuse without a gesture; the switch just stays quiet */
  }
}

function looking(): boolean {
  if (typeof document === 'undefined') return true;
  return !document.hidden && document.hasFocus();
}

/**
 * Shows a notice when the window is not looking. A click brings the window
 * forward and runs the given action, for example opening the right chat.
 */
export function showNotice(title: string, body: string, onClick?: () => void) {
  if (!enabled || !supported() || looking()) return;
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

/** Cuts a message for a one-line notice. */
export function short(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
