import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createApi } from './api.mjs';
import { initDb } from './db.mjs';
import { attachRealtime } from './realtime.mjs';
import { purgeSessions } from './auth.mjs';

// COVE_PORT wins so a host that injects its own PORT cannot move the API away
// from the port the web dev server proxies to.
const PORT = Number(process.env.COVE_PORT || process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const root = process.cwd();
const SITE_ORIGIN = (process.env.SITE_ORIGIN || '').replace(/\/$/, '');

const app = express();
app.disable('x-powered-by');

if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss: https://challenges.cloudflare.com https://cloudflareinsights.com",
  "frame-src https://challenges.cloudflare.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader(
    'Permissions-Policy',
    'microphone=(self), camera=(), geolocation=(), payment=(), usb=()',
  );
  // req.secure already follows X-Forwarded-Proto when trust proxy is on.
  // Never trust the env flag alone: plain http must stay usable for local runs.
  const secure = req.secure;
  res.setHeader(
    'Content-Security-Policy',
    // Only ask for secure subresources when this response is already secure.
    // On plain http (local runs) that directive would block the bundle.
    secure ? `${CSP}; upgrade-insecure-requests` : CSP,
  );
  if (secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '96kb', strict: true }));

// Cross-site request guard: a state-changing call must come from this origin.
// Browsers send Origin on every non-GET fetch, so a hostile page is refused
// even though the session cookie is sent automatically.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();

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

app.use('/api', createApi(express));

const dist = path.join(root, 'dist');
const indexFile = path.join(dist, 'index.html');

if (fs.existsSync(indexFile)) {
  app.use(
    '/assets',
    express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }),
  );
  app.use(
    express.static(dist, {
      index: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexFile);
  });
} else {
  app.get('/', (_req, res) => {
    res
      .type('text/plain')
      .send('Cove API is running. Start the UI with "npm run dev" or build it with "npm run build".');
  });
}

app.use((err, _req, res, _next) => {
  console.error('[api]', err);
  const status = Number(err?.status) || (err?.type === 'entity.too.large' ? 413 : 400);
  const message =
    status === 413
      ? 'That request is too large.'
      : status >= 500
        ? 'Something went wrong on the server.'
        : 'Bad request.';
  res.status(status >= 500 ? 500 : status).json({ error: message });
});

await initDb().catch((error) => {
  console.error('[db] cannot reach the database:', error.message);
  console.error('Check DATABASE_URL in .env (Neon dashboard → Connect).');
  process.exit(1);
});

purgeSessions().catch(() => undefined);
setInterval(() => void purgeSessions().catch(() => undefined), 60 * 60_000).unref();

const server = http.createServer(app);
attachRealtime(server);

server.listen(PORT, HOST, () => {
  console.log(`Cove listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
