/**
 * Cloudflare Pages proxy for Cove.
 *
 * Pages serves the static build. This worker forwards /api/* and /ws to the
 * Node server that runs Cove (the $5 VPS), so the browser sees one origin:
 * cookies stay first-party and no CORS setup is needed.
 *
 * Set API_ORIGIN in the Pages project (Settings → Environment variables), for
 * example https://api.covevoice.com, then put this file in the build output:
 *
 *   cp deploy/pages/_worker.js dist/_worker.js
 *   npx wrangler pages deploy dist --project-name cove
 *
 * Without API_ORIGIN the worker answers 503 for API calls and the site can
 * still load, so a preview deploy never shows a silent failure.
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const needsApi = url.pathname.startsWith('/api/') || url.pathname === '/ws';

    if (!needsApi) return env.ASSETS.fetch(request);

    const origin = (env.API_ORIGIN || '').replace(/\/$/, '');
    if (!origin) {
      return new Response(
        JSON.stringify({ error: 'The Cove API host is not set yet (API_ORIGIN).' }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    }

    const target = new URL(url.pathname + url.search, origin);
    return fetch(new Request(target, request));
  },
};
