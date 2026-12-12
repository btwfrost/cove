/** Message list rules that do not touch the store, so a test can run them alone. */

type Timed = { id: string; createdAt: number };

/**
 * Adds a message, or replaces one with the same id. A new message takes its
 * place by time, so one that arrives late lands where it belongs.
 */
export function withOrderedMessage<T extends Timed>(list: T[], message: T): T[] {
  if (list.some((one) => one.id === message.id)) {
    return list.map((one) => (one.id === message.id ? message : one));
  }
  return [...list, message].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Merges the messages already on screen with a page fetched after a reconnect.
 * The list stays in time order and no id appears twice.
 */
export function mergeInTimeOrder<T extends Timed>(current: T[], incoming: T[]): T[] {
  const byId = new Map(current.map((one) => [one.id, one]));
  for (const one of incoming) byId.set(one.id, one);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Walks back from the newest page until it overlaps the messages already on
 * screen, so a long outage leaves no hole. The page count is a safe limit.
 * `newest` holds the first page, and `fetchPage` asks for the page before a
 * given time.
 */
export async function collectBackfill<T extends Timed>(
  newest: { messages: T[]; hasMore: boolean },
  oldestKnown: number,
  fetchPage: (before: number) => Promise<{ messages: T[]; hasMore: boolean }>,
  maxPages = 12,
): Promise<T[]> {
  let all = newest.messages;
  let more = newest.hasMore;
  let cursor = all[0]?.createdAt;
  let pages = 1;
  while (more && cursor > oldestKnown && pages < maxPages) {
    const page = await fetchPage(cursor);
    if (!page.messages.length) break;
    all = [...page.messages, ...all];
    cursor = page.messages[0].createdAt;
    more = page.hasMore;
    pages += 1;
  }
  return all;
}
