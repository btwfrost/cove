// Base HTTP middleware: visitor address, canonical host, security headers,
// API rate limits, the Stripe raw-body route, CSRF and body parsing.
import express from 'express';
import { stripeWebhook } from '../billing.mjs';
import { sfuWebhook } from '../routes/sfuWebhook.mjs';
import { sfuConfigs } from '../sfu.mjs';
import { take, waitSeconds, remaining } from '../rate.mjs';
import { visitorAddress } from '../client-ip.mjs';
import {
  ANALYTICS_ORIGIN as ANALYTICS_HOST,
  PUBLIC_HOST,
  PUBLIC_ORIGIN,
  SITE_ORIGIN,
  analyticsEnabled,
} from '../instance.mjs';

// One cheap limiter for the whole API. Pictures and the status route are
// skipped, because a page loads many pictures at once and monitors poll status.
const RATE_WINDOW_MS = 60_000;
// Reads and writes have separate ceilings. A page that loads many pictures and
// one bootstrap read is cheap; a script that posts is not.
const RATE_MAX = 600;
const RATE_WRITE_MAX = 120;
// The smoke suite and local development fire hundreds of requests from one
// address. The limiter is on in production (Fly sets NODE_ENV), and can be
// forced anywhere with COVE_RATE_LIMIT=on.
const RATE_ENABLED =
  process.env.NODE_ENV === 'production' || process.env.COVE_RATE_LIMIT === 'on';

// JSON requests get a small reader. Upload routes keep their own raw reader
// after authentication, the rate limit, the kind check and the per-plan byte
// cap, so no upload bytes are buffered before those checks pass.
const jsonReader = express.json({ limit: '96kb', strict: true });
const UPLOAD_PATH = /^\/api\/(?:media|bot\/media)\/?$/;

// Browser pages need the configured SFU origin (and its WebSocket form) in
// connect-src to reach LiveKit. API answers keep the base CSP so they stay
// identical to the Rust server's API headers.
function sfuConnectSources(values) {
  const parts = [];
  for (const raw of Array.isArray(values) ? values : [values]) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    try {
      const url = new URL(text);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host) continue;
      const websocket = url.protocol === 'https:' ? `wss://${url.host}` : `ws://${url.host}`;
      parts.push(`${url.origin} ${websocket}`);
    } catch {
      /* skip bad SFU URL */
    }
  }
  return parts.length ? ` ${[...new Set(parts)].join(' ')}` : '';
}

export function installBaseMiddleware(app) {
  // Cloudflare sends the visitor address first in X-Forwarded-For, and Fly adds
  // its own hop after it. Trusting only one hop made req.ip the Cloudflare edge
  // address, so every visitor behind that edge shared one rate-limit bucket.
  if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', true);

  // Who is asking, for limits only. A forwarded address is used only when the
  // request really came through Cloudflare; a direct hit on the Fly address gets
  // its own socket address, so a faked header cannot buy a fresh bucket.
  app.use((req, _res, next) => {
    req.clientIp = visitorAddress(req.headers, req.socket.remoteAddress);
    next();
  });

  // www and the apex name are the same site. A permanent redirect keeps one
  // address in search results, in links and in the canonical tag. Only the
  // configured public host can redirect: a request with some other Host header
  // must not turn this server into an open redirect.
  app.use((req, res, next) => {
    const host = String(req.headers.host ?? '').toLowerCase();
    if (host !== `www.${PUBLIC_HOST}`.toLowerCase()) return next();
    res.redirect(301, `${PUBLIC_ORIGIN}${req.originalUrl}`);
  });

  // Self-hosted copies do not load the official analytics account. The script tag
  // in index.html is removed later when analytics is off for this instance.
  const ANALYTICS_ON = analyticsEnabled();
  const ANALYTICS_CSP = ANALYTICS_ON ? ` ${ANALYTICS_HOST}` : '';
  const SFU_CSP = sfuConnectSources(sfuConfigs().map((config) => config.url));

  const cspFor = (withSfu) =>
    [
      "default-src 'self'",
      `script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com${ANALYTICS_CSP}`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob:",
      `connect-src 'self' ws: wss: https://challenges.cloudflare.com https://cloudflareinsights.com${ANALYTICS_CSP}${withSfu ? SFU_CSP : ''}`,
      'frame-src https://challenges.cloudflare.com',
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ');
  const CSP = cspFor(false);
  const PAGE_CSP = cspFor(true);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Origin-Agent-Cluster', '?1');
    res.setHeader(
      'Permissions-Policy',
      'microphone=(self), display-capture=(self), camera=(self), geolocation=(), payment=(), usb=()',
    );
    // req.secure already follows X-Forwarded-Proto when trust proxy is on.
    // Never trust the env flag alone: plain http must stay usable for local runs.
    const secure = req.secure;
    const responseCsp = String(req.path ?? '').startsWith('/api/') ? CSP : PAGE_CSP;
    res.setHeader(
      'Content-Security-Policy',
      // Only ask for secure subresources when this response is already secure.
      // On plain http (local runs) that directive would block the bundle.
      secure ? `${responseCsp}; upgrade-insecure-requests` : responseCsp,
    );
    if (secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }
    next();
  });
}

export function installApiMiddleware(app) {
  // LiveKit signs the raw webhook bytes with a JWT and sends no browser Origin.
  // Mount it before the API limiter, cross-site guard and JSON reader.
  app.post(
    '/api/sfu/webhook',
    express.raw({ type: () => true, limit: '1mb' }),
    sfuWebhook,
  );

  app.use('/api', (req, res, next) => {
    if (!RATE_ENABLED) return next();
    if (req.path === '/status') return next();

    const key = req.clientIp || req.socket.remoteAddress || 'unknown';
    const mediaRead = req.method === 'GET' && req.path.startsWith('/media/');
    // The shell read and the pictures used to skip the limiter completely, which
    // left the two heaviest reads unwatched. They get their own, larger budget.
    if (
      mediaRead ||
      (req.method === 'GET' && (req.path === '/bootstrap' || req.path === '/config'))
    ) {
      const limit = mediaRead ? 900 : 300;
      const budget = `heavy:${key}`;
      if (!take(budget, limit, RATE_WINDOW_MS)) {
        res.setHeader('Retry-After', String(waitSeconds(budget)));
        res.setHeader('X-RateLimit-Limit', String(limit));
        res.setHeader('X-RateLimit-Remaining', '0');
        res.status(429).json({ error: 'Too many requests. Slow down.' });
        return;
      }
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(remaining(budget, limit)));
      return next();
    }

    const writing = req.method !== 'GET' && req.method !== 'HEAD';
    const reads = `api:${key}`;
    const writes = `write:${key}`;
    const limit = writing ? RATE_WRITE_MAX : RATE_MAX;
    // A read is counted once. A write is counted in the general budget and in
    // the write budget, as before.
    const underReads = take(reads, RATE_MAX, RATE_WINDOW_MS);
    const underWrites = writing ? take(writes, RATE_WRITE_MAX, RATE_WINDOW_MS) : true;
    if (!underReads || !underWrites) {
      res.setHeader('Retry-After', String(waitSeconds(writing ? writes : reads)));
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.status(429).json({ error: 'Too many requests. Slow down.' });
      return;
    }
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader(
      'X-RateLimit-Remaining',
      String(writing ? remaining(writes, RATE_WRITE_MAX) : remaining(reads, RATE_MAX)),
    );
    next();
  });

  // Stripe signs the raw bytes. This route must read them before any body parser
  // or cross-site guard; Stripe does not send a browser Origin header.
  app.post(
    '/api/stripe/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    stripeWebhook,
  );

  // Cross-site request guard: a state-changing call must come from this origin.
  // Browsers send Origin on every non-GET fetch, so a hostile page is refused
  // even though the session cookie is sent automatically. Sign-in, sign-up,
  // two-factor, password reset and recovery routes must always send Origin,
  // so a proxy that strips it cannot reach them. This runs before any body
  // parser, so a cross-site large post is rejected without reading it.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();

    // Express routes match without case sensitivity, so lower-case the path
    // before the guard decides which paths are credential routes.
    const path = req.path.toLowerCase();
    const authRoute = path === '/auth' || path.startsWith('/auth/');
    const origin = req.headers.origin;
    if (origin) {
      let allowed = false;
      try {
        const parsed = new URL(origin);
        allowed = parsed.host === req.headers.host || (SITE_ORIGIN !== '' && origin === SITE_ORIGIN);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        res.status(403).json({ error: 'Cross-site request blocked.' });
        return;
      }
      return next();
    }

    if (authRoute) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    next();
  });

  // API answers are private and must not be cached by a browser or a proxy.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use((req, res, next) => {
    if (UPLOAD_PATH.test(req.path)) return next();
    return jsonReader(req, res, next);
  });
}

// Public pages that read the database get a cheap per-address budget. Tests
// run with the production limiter off, so this only guards real traffic.
export function publicPageLimit(req, res, limit = 180) {
  if (!RATE_ENABLED) return true;
  const key = req.clientIp || req.socket.remoteAddress || 'unknown';
  const bucket = `page:${key}`;
  if (take(bucket, limit, RATE_WINDOW_MS)) return true;
  res.setHeader('Retry-After', String(waitSeconds(bucket)));
  res.setHeader('Cache-Control', 'no-store');
  res.status(429).type('text/plain').send('Too many requests. Slow down.');
  return false;
}

export function errorHandler(err, req, res, _next) {
  const status = Number(err?.status) || (err?.type === 'entity.too.large' ? 413 : 400);
  // Never log the raw error object or err.body: a JSON parse error carries
  // the request text, which can contain a password or other secret.
  if (status >= 500) {
    const message = String(err?.message ?? 'error').replace(/[\r\n]+/g, ' ').slice(0, 200);
    console.error('[api]', req.method, req.path, status, err?.type ?? 'error', message);
  } else {
    console.warn('[api]', req.method, req.path, status, err?.type ?? 'bad-request');
  }
  const message =
    status === 413
      ? 'That request is too large.'
      : status >= 500
        ? 'Something went wrong on the server.'
        : 'Bad request.';
  res.status(status >= 500 ? 500 : status).json({ error: message });
}
