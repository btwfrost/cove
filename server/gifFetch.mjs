// Fetches a Giphy picture under the size cap. A Giphy link that is over the
// cap is tried again with a smaller Giphy rendition of the same GIF, so a big
// pick still sends instead of failing as too large. No database calls live
// here, so the fallback loop can be checked with a fake fetch.
import { gifCandidates, isGifUrl, MAX_GIF_BYTES } from './gifRules.mjs';

const TYPES = new Set(['image/gif', 'image/webp', 'image/png', 'image/jpeg']);
const FETCH_TIMEOUT_MS = 8000;
const OVERALL_TIMEOUT_MS = 12_000;

async function readLimited(answer, maxBytes) {
  const stated = Number(answer.headers.get('content-length') ?? 0);
  if (stated > maxBytes) {
    await answer.body?.cancel().catch(() => undefined);
    return { tooLarge: true };
  }

  // A host may omit Content-Length, so count while reading and stop as soon as
  // the cap is passed. Buffering first would let a huge response use the RAM.
  try {
    const reader = answer.body?.getReader();
    if (!reader) throw new Error('No body');
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
    if (total === 0) return { error: 'That GIF was empty.' };
    return { bytes: Buffer.concat(chunks, total) };
  } catch {
    return { error: 'That GIF could not be fetched.' };
  }
}

/**
 * Returns { ok: true, mime, bytes } or { ok: false, status, error }.
 * Tests can pass a fake fetch and a smaller cap; routes use the defaults.
 */
export async function fetchGif(
  gifUrl,
  {
    maxBytes = MAX_GIF_BYTES,
    fetchImpl = fetch,
    timeoutMs = OVERALL_TIMEOUT_MS,
    perTryMs = FETCH_TIMEOUT_MS,
  } = {},
) {
  if (!isGifUrl(gifUrl)) {
    return { ok: false, status: 400, error: 'That GIF address is not allowed.' };
  }
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_GIF_BYTES;
  const deadline = Date.now() + timeoutMs;
  let sawTooLarge = false;
  let lastError = 'That GIF could not be fetched.';

  for (const candidate of gifCandidates(gifUrl)) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let answer;
    try {
      answer = await fetchImpl(candidate, {
        signal: AbortSignal.timeout(Math.min(perTryMs, left)),
        redirect: 'error',
        headers: { accept: 'image/gif,image/webp,image/png,image/jpeg' },
      });
    } catch {
      lastError = 'That GIF could not be fetched.';
      continue;
    }
    if (!answer.ok) {
      await answer.body?.cancel().catch(() => undefined);
      lastError = 'That GIF could not be fetched.';
      continue;
    }

    const mime = String(answer.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!TYPES.has(mime)) {
      await answer.body?.cancel().catch(() => undefined);
      return { ok: false, status: 400, error: 'That address is not a picture.' };
    }

    const read = await readLimited(answer, cap);
    if (read.tooLarge) {
      sawTooLarge = true;
      continue;
    }
    if (read.error) {
      lastError = read.error;
      continue;
    }

    return { ok: true, mime, bytes: read.bytes };
  }

  if (sawTooLarge) return { ok: false, status: 400, error: 'That GIF is too large.' };
  return { ok: false, status: 400, error: lastError };
}
