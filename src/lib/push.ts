// Notices that arrive when the tab is closed. The browser keeps a
// subscription; the server sends a small message to it.

export type PushState = 'unsupported' | 'off' | 'on';

const PUSH_OFF_KEY = 'cove.push.off';

export function pushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
}

function pushTurnedOff(): boolean {
  try {
    return localStorage.getItem(PUSH_OFF_KEY) === '1';
  } catch {
    return false;
  }
}

function keyBytes(base64: string): Uint8Array {
  const padded = base64.replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  try {
    return await navigator.serviceWorker.ready;
  } catch {
    return null;
  }
}

export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const ready = await registration();
  if (!ready) return 'off';
  try {
    const subscription = await ready.pushManager.getSubscription();
    if (!subscription) return 'off';
    return Notification.permission === 'granted' ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

/**
 * Turns notices on. Returns a short message on failure, '' on success.
 * Automatic setup runs after the browser notice permission is granted; it
 * respects an explicit opt-out from the settings switch.
 */
export async function enablePush(options: { auto?: boolean } = {}): Promise<string> {
  if (options.auto && pushTurnedOff()) return '';
  if (!pushSupported()) return 'This browser cannot show notices.';
  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default') {
    if (options.auto) return '';
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = 'denied';
    }
  }
  if (permission !== 'granted') return 'Notices are blocked in this browser.';

  const ready = await registration();
  if (!ready) return 'The offline worker is not ready yet. Try again in a moment.';

  let publicKey = '';
  try {
    const res = await fetch('/api/push/key', { credentials: 'same-origin' });
    const data = (await res.json()) as { publicKey?: string | null };
    publicKey = data?.publicKey ?? '';
  } catch {
    return 'Could not reach the server.';
  }
  if (!publicKey) return 'Notices are off on this server.';

  try {
    const existing = await ready.pushManager.getSubscription();
    const subscription =
      existing ??
      (await ready.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(publicKey) as BufferSource,
      }));

    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(subscription.toJSON()),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      return data?.error ?? 'Could not save this device.';
    }
    try {
      localStorage.removeItem(PUSH_OFF_KEY);
    } catch {
      /* private mode: the choice lasts for this visit */
    }
    return '';
  } catch {
    return 'Could not set up notices on this device.';
  }
}

/** Turns notices off. Returns a short message on failure, '' on success. */
export async function disablePush(): Promise<string> {
  if (!pushSupported()) return '';
  try {
    localStorage.setItem(PUSH_OFF_KEY, '1');
  } catch {
    /* private mode: the choice lasts for this visit */
  }
  const ready = await registration();
  if (!ready) return '';
  try {
    const subscription = await ready.pushManager.getSubscription();
    if (!subscription) return '';
    await fetch('/api/push/unsubscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    }).catch(() => undefined);
    await subscription.unsubscribe();
    return '';
  } catch {
    return 'Could not turn notices off.';
  }
}
