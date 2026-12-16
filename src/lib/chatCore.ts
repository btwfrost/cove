import type { Message } from './types';

export type OutgoingFile = {
  id: string;
  url: string;
  type: 'image' | 'video' | 'file';
  name?: string;
  size?: number;
};

export type ReplyTarget = { id: string; authorName: string; content: string };

export function meteredConnection() {
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  return Boolean(connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? ''));
}

export type WarmQueueOptions = {
  ids: string[];
  delay: number;
  gap: number;
  /** False stops the queue: the page it was warming is no longer in front. */
  ready: () => boolean;
  /** True waits briefly for the open view to finish its own read first. */
  busy?: () => boolean;
  busyDelay?: number;
  has: (id: string) => boolean;
  load: (id: string) => Promise<unknown>;
};

/** One quiet queue for background first pages. It pauses in a hidden tab, stops
 * on a metered network, and never overlaps the read of the open view. */
export function createWarmQueue() {
  let ticket = 0;
  let timer: number | null = null;

  function cancel() {
    ticket += 1;
    if (timer) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function start(options: WarmQueueOptions) {
    cancel();
    if (meteredConnection() || options.ids.length === 0) return;
    const mine = ticket;
    let index = 0;
    const next = () => {
      if (mine !== ticket) return;
      if (!options.ready()) return;
      if (document.hidden) {
        timer = window.setTimeout(next, 1000);
        return;
      }
      if (options.busy?.()) {
        timer = window.setTimeout(next, options.busyDelay ?? 400);
        return;
      }
      const id = options.ids[index++];
      if (!id) return;
      if (options.has(id)) {
        timer = window.setTimeout(next, options.gap);
        return;
      }
      void options.load(id).finally(() => {
        if (mine === ticket) timer = window.setTimeout(next, options.gap);
      });
    };
    timer = window.setTimeout(next, options.delay);
  }

  return { start, cancel };
}

/**
 * Sends a picked GIF as a picture. The server fetches and stores it; the
 * message holds no link text. A short fetch keeps the API client untouched.
 */
export async function postGif(path: string, body: { gif: string; id: string }) {
  const response = await fetch(`/api${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as {
    message?: Message;
    error?: string;
  } | null;
  if (!response.ok || !data?.message) {
    throw new Error(data?.error ?? 'Could not send that GIF.');
  }
  return data.message;
}
