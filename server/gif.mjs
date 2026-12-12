// GIF search and trending for the message box. The key stays on the server,
// answers are cached for ten minutes, and one visitor may ask twenty times a
// minute.
import { take } from './rate.mjs';
import { plainText } from './text.mjs';
import { requireAuth } from './auth.mjs';

const TTL_MS = 10 * 60 * 1000;
const cache = new Map();
const KEY = () => process.env.GIF_API_KEY || '';
// One line at boot: an operator can see whether the key reached the server.
console.log(`[gif] search ${KEY().trim() ? 'on' : 'off'}`);

function apiKey() {
  return KEY().trim();
}

/** Giphy rows to the small shape the panel uses. */
function shape(data) {
  return (data?.data ?? [])
    .map((item) => ({
      id: String(item.id ?? ''),
      title: String(item.title ?? 'GIF'),
      url: String(item.images?.original?.url ?? ''),
      preview: String(item.images?.fixed_width_small?.url ?? item.images?.preview_gif?.url ?? ''),
    }))
    .filter((item) => item.id && /^https:\/\//.test(item.url) && /^https:\/\//.test(item.preview))
    .slice(0, 24);
}

function who(req) {
  return req.clientIp || req.socket.remoteAddress || 'unknown';
}

function noKey(res) {
  return res.status(503).json({
    error: 'GIF search is not set up yet. Paste a GIF link instead.',
  });
}

function tooMany(res) {
  res.setHeader('Retry-After', '60');
  return res.status(429).json({ error: 'Too many GIF searches. Slow down.' });
}

export function createGifRouter(express) {
  const router = express.Router();

  /** Search Giphy, or answer from the ten-minute cache. */
  async function ask(kind, key, params, res, limitKey) {
    if (!apiKey()) return noKey(res);
    if (!take(limitKey, 20, 60 * 1000)) return tooMany(res);

    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) {
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.json(hit.body);
      return;
    }

    try {
      const url = new URL(`https://api.giphy.com/v1/gifs/${kind}`);
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      url.searchParams.set('limit', '24');
      url.searchParams.set('rating', 'pg-13');
      url.searchParams.set('api_key', apiKey());
      const answer = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!answer.ok) {
        return res.status(502).json({ error: 'The GIF service did not answer.' });
      }
      const body = { results: shape(await answer.json()) };
      // Keep the cache small: drop old answers and cap the number of words.
      if (cache.size > 500) {
        for (const [oldKey, entry] of cache) {
          if (Date.now() - entry.at >= TTL_MS) cache.delete(oldKey);
        }
        while (cache.size > 500) cache.delete(cache.keys().next().value);
      }
      cache.set(key, { at: Date.now(), body });
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.json(body);
    } catch {
      res.status(502).json({ error: 'The GIF service did not answer.' });
    }
  }

  router.get('/gifs/trending', requireAuth, async (req, res) => {
    await ask('trending', 'trending', {}, res, `giftrend:${who(req)}`);
  });

  router.get('/gifs', requireAuth, async (req, res) => {
    const query = plainText(req.query.q, 60);
    if (query.length < 2) return res.status(400).json({ error: 'Type at least two letters.' });
    await ask('search', `q:${query.toLowerCase()}`, { q: query }, res, `gif:${who(req)}`);
  });

  return router;
}
