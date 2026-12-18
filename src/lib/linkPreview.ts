import { api } from './api';
import type { LinkPreview } from './types';

const cache = new Map<string, LinkPreview | null>();
const pending = new Map<string, Promise<LinkPreview | null>>();

/** The first http(s) address in a message, with common trailing punctuation removed. */
export function firstLink(content: string): string | null {
  const text = String(content ?? '');
  if (!text) return null;
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [];
  for (const raw of matches) {
    let candidate = raw.replace(/[),.;:!?\]]+$/g, '');
    if (candidate.endsWith(')') && !candidate.includes('(')) {
      candidate = candidate.slice(0, -1);
    }
    if (!candidate || candidate.length > 2048) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString();
    } catch {
      /* not a link after all */
    }
  }
  return null;
}

/** One preview request per address per tab; the server caches across tabs. */
export function loadLinkPreview(url: string): Promise<LinkPreview | null> {
  if (cache.has(url)) return Promise.resolve(cache.get(url) ?? null);
  const running = pending.get(url);
  if (running) return running;
  const task = api
    .linkPreview(url)
    .then((result) => {
      cache.set(url, result.preview ?? null);
      return result.preview ?? null;
    })
    .catch(() => {
      // A failed lookup is kept for this tab only, briefly, so a scrolling
      // list does not keep retrying the same broken host.
      cache.set(url, null);
      return null;
    })
    .finally(() => {
      pending.delete(url);
    });
  pending.set(url, task);
  return task;
}
