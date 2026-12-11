// GIF search for the message box. The key stays on the server, answers are
// cached for ten minutes, and one visitor may ask twenty times a minute.
import { take } from './rate.mjs';

const TTL_MS = 10 * 60 * 1000;
const cache = new Map();
const KEY = () => process.env.GIF_API_KEY || '';
// One line at boot: an operator can see whether the key reached the server.
console.log(`[gif] search ${KEY().trim() ? 'on' : 'off'}`);

function apiKey() {
  return KEY().trim();
}

export function createGifRouter(express) {
  const router = express.Router();

  router.get('/gifs', async (req, res) => {
    const query = String(req.query.q ?? '').trim().slice(0, 60);
    if (query.length < 2) return res.status(400).json({ error: 'Type at least two letters.' });
    if (!apiKey()) {
      return res.status(503).json({
        error: 'GIF search is not set up yet. Paste a GIF link instead.',
      });
    }
    const who = req.clientIp || req.socket.remoteAddress || 'unknown';
    if (!take(`gif:${who}`, 20, 60 * 1000)) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ error: 'Too many GIF searches. Slow down.' });
    }

    const hit = cache.get(query);
    if (hit && Date.now() - hit.at < TTL_MS) {
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.json(hit.body);
      return;
    }

    try {
      const url = new URL('https://api.giphy.com/v1/gifs/search');
      url.searchParams.set('q', query);
      url.searchParams.set('limit', '24');
      url.searchParams.set('rating', 'pg-13');
      url.searchParams.set('api_key', apiKey());
      const answer = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!answer.ok) {
        return res.status(502).json({ error: 'The GIF service did not answer.' });
      }
      const data = await answer.json();
      const results = (data?.data ?? [])
        .map((item) => ({
          id: String(item.id ?? ''),
          title: String(item.title ?? 'GIF'),
          url: String(item.images?.original?.url ?? ''),
          preview: String(
            item.images?.fixed_width_small?.url ?? item.images?.preview_gif?.url ?? '',
          ),
        }))
        .filter((item) => item.id && /^https:\/\//.test(item.url) && /^https:\/\//.test(item.preview))
        .slice(0, 24);
      const body = { results };
      cache.set(query, { at: Date.now(), body });
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.json(body);
    } catch {
      res.status(502).json({ error: 'The GIF service did not answer.' });
    }
  });

  return router;
}
