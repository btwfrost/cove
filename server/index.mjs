import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { createApi } from './api.mjs';
import { all, initDb } from './db.mjs';
import { attachRealtime } from './realtime.mjs';
import { purgeSessions } from './auth.mjs';
import { statusHandler, warmStatusCounts } from './status.mjs';
import { createGifRouter } from './gif.mjs';
import { take, waitSeconds, remaining } from './rate.mjs';
import { visitorAddress } from './client-ip.mjs';
import { createPolicy, initPolicy } from './policy.mjs';
import { createPush } from './push.mjs';
import { createBusRouter } from './internal.mjs';
import { contentPages, installer, notFoundPage } from './pages.mjs';
import {
  directoryHtml,
  directoryPage,
  pinnedServers,
  publicServer,
  serverPage,
} from './directory.mjs';
import { invitePage } from './invitePage.mjs';
import { botDirectoryHtml } from './botDirectory.mjs';
import { landingPage } from './landing.mjs';
import { importPage } from './importPage.mjs';
import { bumpOnce, dayKey, onceKey } from './metrics.mjs';
import { startMediaPrune } from './mediaPrune.mjs';
import { startRenewalReminders } from './renewals.mjs';
import { startHelperBot } from './helperBot.mjs';
import { startScheduledMessages } from './scheduled.mjs';
import { stripeWebhook } from './billing.mjs';
import { turnstileEnabled, turnstileSiteKey } from './turnstile.mjs';
import {
  ANALYTICS_ORIGIN as ANALYTICS_HOST,
  ANALYTICS_TAG,
  PUBLIC_HOST,
  PUBLIC_ORIGIN,
  SITE_ORIGIN,
  analyticsEnabled,
} from './instance.mjs';

// A failed request must never end the whole service. Express 4 does not catch a
// rejected handler, so this is the last line of defence: log it and keep going.
process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  console.error('[unhandled]', message);
});

// COVE_PORT wins so a host that injects its own PORT cannot move the API away
// from the port the web dev server proxies to.
const PORT = Number(process.env.COVE_PORT || process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const root = process.cwd();

const app = express();
app.disable('x-powered-by');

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
// in index.html is removed below when analytics is off for this instance.
const ANALYTICS_ON = analyticsEnabled();
const ANALYTICS_CSP = ANALYTICS_ON ? ` ${ANALYTICS_HOST}` : '';

const CSP = [
  "default-src 'self'",
  `script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com${ANALYTICS_CSP}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  `connect-src 'self' ws: wss: https://challenges.cloudflare.com https://cloudflareinsights.com${ANALYTICS_CSP}`,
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
    'microphone=(self), display-capture=(self), camera=(self), geolocation=(), payment=(), usb=()',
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

// Public pages that search engines ask for. They come before the SPA catch-all
// so they answer with their own content, never the app shell.
const SITEMAP_PATHS = [
  '/',
  '/discord-alternative',
  '/servers',
  '/about',
  '/faq',
  '/import',
  '/download',
  '/rules',
  '/terms',
  '/privacy',
  '/contact',
  '/status',
];
// Every address but the front page is a monthly page. The written pages are
// worth a little more than the legal small print.
const SITEMAP_PRIORITY = {
  '/': '1.0',
  '/discord-alternative': '0.8',
  '/servers': '0.9',
  '/about': '0.7',
  '/faq': '0.7',
  '/import': '0.8',
  '/download': '0.8',
};

/**
 * The served source changes when a page changes. In the deploy image the copy
 * time is the build time, so the sitemap date follows the content instead of a
 * hand-edited string that goes stale.
 */
function fileDate(...names) {
  try {
    const newest = Math.max(...names.map((name) => fs.statSync(path.join(process.cwd(), name)).mtimeMs));
    if (Number.isFinite(newest) && newest > 0) return new Date(newest).toISOString().slice(0, 10);
  } catch {
    /* a source file can be absent in a slim runtime image */
  }
  return null;
}
const CONTENT_LAST_MOD =
  fileDate('server/pages.mjs', 'server/landing.mjs', 'server/directory.mjs') ?? '2026-12-12';
const DOWNLOAD_LAST_MOD = fileDate('desktop/builds/latest.yml') ?? CONTENT_LAST_MOD;

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Google asks for a square icon over 48 px. Keep /favicon.ico so old
// crawlers and browsers get a real picture, not a 404.
app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(path.join(dist, 'icon-192.png'));
});

app.get('/sitemap.xml', async (_req, res) => {
  const origin = xmlEscape(PUBLIC_ORIGIN);
  const urls = SITEMAP_PATHS.map((entry) => {
    const lastmod = entry === '/download' ? DOWNLOAD_LAST_MOD : CONTENT_LAST_MOD;
    const changefreq =
      entry === '/' || entry === '/status' || entry === '/servers'
        ? 'daily'
        : entry === '/download'
          ? 'weekly'
          : 'monthly';
    return `  <url>\n    <loc>${origin}${entry === '/' ? '/' : entry}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${SITEMAP_PRIORITY[entry] ?? '0.6'}</priority>\n  </url>`;
  }).join('\n');
  // Every listed server is its own page, so a search engine can find it.
  let servers = '';
  try {
    const rows = await all(
      'SELECT id FROM guilds WHERE listed = TRUE AND directory_blocked = FALSE ORDER BY name LIMIT 500',
    );
    servers = rows
      .map(
        (row) =>
          `  <url>\n    <loc>${origin}/servers/${xmlEscape(row.id)}</loc>\n    <lastmod>${CONTENT_LAST_MOD}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>0.7</priority>\n  </url>`,
      )
      .join('\n');
  } catch {
    /* a database that cannot answer still sends the static pages */
  }
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}${
      servers ? `\n${servers}` : ''
    }\n</urlset>\n`,
  );
});

app.get('/robots.txt', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(
    [
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/',
      'Disallow: /ws',
      // The app pages answer with an X-Robots-Tag: noindex header. Google can
      // read that header only when the page is crawlable, so these paths stay
      // out of robots.txt. Invite codes and direct-message links stay blocked:
      // a crawler must never follow a private address.
      'Disallow: /invite/',
      'Disallow: /g/',
      'Disallow: /dm/',
      'Disallow: /dm-invite/',
      'Disallow: /turnstile-embed',
      'Disallow: /download/windows',
      '',
      `Sitemap: ${PUBLIC_ORIGIN}/sitemap.xml`,
      '',
    ].join('\n'),
  );
});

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
const RATE_ENABLED = process.env.NODE_ENV === 'production' || process.env.COVE_RATE_LIMIT === 'on';

app.use('/api', (req, res, next) => {
  if (!RATE_ENABLED) return next();
  if (req.path === '/status') return next();

  const key = req.clientIp || req.socket.remoteAddress || 'unknown';
  const mediaRead = req.method === 'GET' && req.path.startsWith('/media/');
  // The shell read and the pictures used to skip the limiter completely, which
  // left the two heaviest reads unwatched. They get their own, larger budget.
  if (mediaRead || (req.method === 'GET' && (req.path === '/bootstrap' || req.path === '/config'))) {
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
app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), stripeWebhook);

// Cross-site request guard: a state-changing call must come from this origin.
// Browsers send Origin on every non-GET fetch, so a hostile page is refused
// even though the session cookie is sent automatically. This runs before any
// body parser, so a cross-site large post is rejected without reading it.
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

// JSON requests get a small reader. Upload routes keep their own raw reader
// after authentication, the rate limit, the kind check and the per-plan byte
// cap, so no upload bytes are buffered before those checks pass.
const jsonReader = express.json({ limit: '96kb', strict: true });
const UPLOAD_PATH = /^\/api\/(?:media|bot\/media)\/?$/;
app.use((req, res, next) => {
  if (UPLOAD_PATH.test(req.path)) return next();
  return jsonReader(req, res, next);
});

// Events from the other machines of this app. Off unless COVE_PEERS and
// COVE_BUS_SECRET are set, and refused for anything that came via the proxy.
app.use(createBusRouter(express));

app.get('/api/status', statusHandler);

// The GIF routes and the slow-mode/retention settings routes need to answer
// before the main API router does. Slow-mode enforcement runs inside the
// message route after its permission and validation checks.
app.use('/api', createGifRouter(express));
app.use('/api', createPolicy(express));
app.use('/api', createPush(express));
app.use('/api', createApi(express));

const dist = path.join(root, 'dist');
const indexFile = path.join(dist, 'index.html');

// Cloudflare gives .js files a four-hour browser cache, which kept an old
// service worker alive after a deploy. This path has no extension, so nothing
// rewrites its no-store header.
app.get('/service-worker', (_req, res) => {
  const worker = path.join(dist, 'sw.js');
  if (!fs.existsSync(worker)) {
    res.status(404).type('text/plain').send('No worker in this build.');
    return;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, must-revalidate');
  res.send(fs.readFileSync(worker, 'utf8'));
});

// The legal pages are one client-side app, so every address got the home
// page's title. Search engines see a duplicate; these lines make each page its
// own title, description and canonical address.
const PAGE_META = {
  '/rules': {
    title: 'Cove community rules — keep it kind',
    description:
      'The short rules for Cove: no harassment, no spam, no illegal content, no scraping. How to report a message or a person to the operator.',
  },
  '/terms': {
    title: 'Cove terms of use',
    description:
      'What you agree to when you use Cove: your account, your content, fair use, the MIT licence for the code, and how the service can change.',
  },
  '/privacy': {
    title: 'Cove privacy notice',
    description:
      'What Cove stores, where it sits, how long it stays, the cookie-free Umami analytics, and how to ask for a copy or for deletion: messages, pictures, sign-in and technical logs.',
  },
  '/contact': {
    title: 'Contact the Cove operator',
    description:
      'Send a data request, a rules question or a security report to the person who runs Cove. Only the operator can read it.',
  },
  '/status': {
    title: 'Cove status — app, database, voice and connections',
    description:
      'Live health of Cove: the app, the database, open connections and voice rooms, refreshed every 30 seconds.',
  },
};

let shellHtml = null;
try {
  shellHtml = fs.readFileSync(indexFile, 'utf8');
  // The shell is built once, but the same image can run at any public origin.
  // Replace the official origin at runtime so canonical, share and noscript
  // links point at the address this copy really uses.
  if (SITE_ORIGIN) shellHtml = shellHtml.replaceAll('https://covevoice.com', SITE_ORIGIN);
  if (!ANALYTICS_ON) shellHtml = shellHtml.replace(ANALYTICS_TAG, '');
} catch {
  // No build on disk; express.static below serves what exists.
}

// The app shell is private. These addresses must still answer 200 so the app
// can open, but search engines must not index them or their invite codes.
const PRIVATE_APP_PATH =
  /^\/(?:app|reset|friends|dms|bots|admin|support|plans|pricing|donate|settings(?:\/.*)?|invite\/[a-zA-Z0-9]+|g\/[0-9a-fA-F-]{36}\/[0-9a-fA-F-]{36}|dm\/[0-9a-fA-F-]{36}|dm-invite\/[A-Za-z0-9_-]{4,64})\/?$/i;

function isPrivateAppPath(pathname) {
  return PRIVATE_APP_PATH.test(pathname);
}

function setNoIndex(res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

function sendShell(res) {
  if (shellHtml) {
    res.type('html').send(shellHtml);
    return;
  }
  res.sendFile(indexFile);
}

function pageHtml(pathname) {
  const meta = PAGE_META[pathname];
  if (!meta || !shellHtml) return null;
  const url = `${PUBLIC_ORIGIN}${pathname}`;
  let html = shellHtml
    .replace(/<title>[^<]*<\/title>/, `<title>${meta.title}</title>`)
    .replace(/(<meta\s+name="description"[^>]*content=")[^"]*(")/, `$1${meta.description}$2`)
    .replace(/(<meta\s+name="robots" content=")[^"]*(")/, '$1index, follow, max-image-preview:large$2')
    .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${meta.title}$2`)
    .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${meta.description}$2`)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${url}$2`)
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${meta.title}$2`)
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${meta.description}$2`)
    .replace(/(<link rel="canonical" href=")[^"]*(")/, `$1${url}$2`);
  // A tag that is absent cannot be replaced. The app shell is shared by the
  // app and the written pages, so a page with no description in the shell gets
  // one after its title instead of an empty meta tag in the search result.
  if (!/<meta\s+name="description"/i.test(html)) {
    html = html.replace(
      /<\/title>/i,
      `</title>\n    <meta name="description" content="${meta.description}" />`,
    );
  }
  if (!/<meta property="og:description"/i.test(html)) {
    html = html.replace(
      /<\/title>/i,
      `</title>\n    <meta property="og:description" content="${meta.description}" />`,
    );
  }
  return html;
}

// A first-party download address. The browser sees covevoice.com, and the route
// always reads latest.yml, so a new release needs no page edit. The first click
// in a region fills a small disk cache; later clicks are served from the app
// and do not depend on GitHub again. This also keeps an LFS quota or a short
// GitHub outage from breaking the main download button.
const DOWNLOAD_CACHE = path.join(os.tmpdir(), 'cove-downloads');

app.get(['/download/windows', '/download/exe'], async (req, res) => {
  const latest = installer();
  // The manifest is ours, but this keeps a hand-edited or damaged file name
  // from becoming a path or a header injection.
  const file = /^Cove-[A-Za-z0-9._-]+\.exe$/.test(latest.file)
    ? latest.file
    : 'Cove-1.0.17-setup.exe';
  // Ask for the exact version, not the stable alias. During a release the
  // stable alias can still point at the old installer while latest.yml already
  // names the new one. The raw build is a fallback until the release exists.
  const version = /^\d+(?:\.\d+)*$/.test(latest.version) ? latest.version : null;
  const release = version
    ? `https://github.com/btwfrost/cove/releases/download/v${version}/${encodeURIComponent(file)}`
    : 'https://github.com/btwfrost/cove/releases/latest/download/Cove-setup.exe';
  const fallback = `https://github.com/btwfrost/cove/raw/main/desktop/builds/${encodeURIComponent(file)}`;
  const cached = path.join(DOWNLOAD_CACHE, file);

  // A 117 MB file is not a page. A dozen clicks an hour is plenty for one
  // person and stops a script from turning the download into free egress.
  const downloadAddress = req.clientIp || req.socket.remoteAddress || 'unknown';
  if (!take(`download:${downloadAddress}`, 12, 60 * 60_000)) {
    return res.status(429).send('Too many downloads. Try again later.');
  }

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
  res.setHeader('Cache-Control', 'public, max-age=300');

  try {
    const stat = await fs.promises.stat(cached);
    if (stat.size > 0 && (!latest.size || stat.size === latest.size)) {
      res.setHeader('Content-Length', stat.size);
      const fileStream = fs.createReadStream(cached);
      fileStream.on('error', () => res.destroy());
      return fileStream.pipe(res);
    }
    // A cache left by an older manifest must not be served under a new name.
    await fs.promises.rm(cached, { force: true });
  } catch {
    /* no cache yet */
  }

  try {
    const get = (url) =>
      fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    let remote = await get(release);
    if (!remote.ok || !remote.body) {
      await remote.body?.cancel().catch(() => undefined);
      remote = await get(fallback);
    }
    if (!remote.ok || !remote.body) throw new Error(`download ${remote.status}`);

    // Fetch the whole file to disk first, and check it against the manifest.
    // A client that cancels leaves no half-written cache, and a release that
    // still has the previous installer is refused instead of handed out.
    await fs.promises.mkdir(DOWNLOAD_CACHE, { recursive: true });
    const temp = `${cached}.${process.pid}.${Date.now()}.part`;
    try {
      const hash = latest.sha512 ? crypto.createHash('sha512') : null;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          hash?.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(remote.body), meter, fs.createWriteStream(temp));
      const written = await fs.promises.stat(temp);
      if (latest.size && written.size !== latest.size) {
        throw new Error(`size ${written.size}, expected ${latest.size}`);
      }
      if (hash && hash.digest('base64') !== latest.sha512) {
        throw new Error('SHA-512 does not match latest.yml');
      }
      await fs.promises.rename(temp, cached);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    const stat = await fs.promises.stat(cached);
    res.setHeader('Content-Length', stat.size);
    const fileStream = fs.createReadStream(cached);
    fileStream.on('error', () => res.destroy());
    fileStream.pipe(res);
  } catch (error) {
    console.error('[download]', error.message);
    if (res.headersSent) res.destroy();
    else res.redirect(302, release);
  }
});

// The desktop app draws its sign-in page from a local file. This small page
// gives that window a real covevoice.com origin for the Turnstile widget. It
// holds no account data and posts only a one-use token to its parent.
app.get('/turnstile-embed', (_req, res) => {
  const rawKey = turnstileEnabled() ? turnstileSiteKey() : '';
  const key = /^[A-Za-z0-9_-]{1,200}$/.test(rawKey) ? rawKey : '';
  res.removeHeader('X-Frame-Options');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "script-src 'self' https://challenges.cloudflare.com",
      "style-src 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com",
      "base-uri 'none'",
      "form-action 'none'",
      // The desktop sign-in page is a file:// document. CSP `*` does not match
      // a file ancestor, so name the file scheme and this site explicitly.
      "frame-ancestors 'self' file:"
    ].join('; '),
  );
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <title>Security check</title>
    <style>
      html, body { margin: 0; min-height: 100%; background: transparent; color-scheme: dark; }
      body { display: flex; align-items: center; justify-content: center; min-height: 72px; overflow: hidden; }
    </style>
  </head>
  <body>
    <div id="turnstile-widget" data-sitekey="${key}"></div>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
    <script src="/turnstile-embed.js"></script>
  </body>
</html>`);
});

// Public pages that read the database get a cheap per-address budget. Tests
// run with the production limiter off, so this only guards real traffic.
const PUBLIC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function publicPageLimit(req, res, limit = 180) {
  if (!RATE_ENABLED) return true;
  const key = req.clientIp || req.socket.remoteAddress || 'unknown';
  const bucket = `page:${key}`;
  if (take(bucket, limit, RATE_WINDOW_MS)) return true;
  res.setHeader('Retry-After', String(waitSeconds(bucket)));
  res.setHeader('Cache-Control', 'no-store');
  res.status(429).type('text/plain').send('Too many requests. Slow down.');
  return false;
}

// The public server directory. Its list changes when an owner lists a server,
// so one answer serves every visit for a minute.
app.get('/servers', async (req, res) => {
  if (!publicPageLimit(req, res, 240)) return;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    res.setHeader(
      'Cache-Control',
      'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
    );
    res.send(await directoryHtml(String(req.query?.tag ?? '')));
  } catch (error) {
    console.error('[directory]', error.message);
    res.setHeader('Cache-Control', 'no-store');
    res.send(directoryPage([], true));
  }
});

// One page for each listed server, written so a search engine and a person
// both read it without running the app.
app.get('/servers/:guildId', async (req, res) => {
  if (!publicPageLimit(req, res)) return;
  if (!PUBLIC_UUID.test(String(req.params.guildId ?? ''))) {
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, '/servers');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    const row = await publicServer(String(req.params.guildId ?? ''));
    if (!row) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, '/servers');
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=900, stale-while-revalidate=3600');
    res.send(serverPage(row));
  } catch (error) {
    console.error('[server page]', error.message);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, '/servers');
  }
});

// How a Discord owner moves a server. Written on the server so a search engine
// reads the steps without JavaScript.
app.get('/import', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=600');
  res.send(importPage());
});

// The page behind an invitation that arrived by email.
app.get('/invite/:code', async (req, res) => {
  if (!publicPageLimit(req, res)) return;
  const code = String(req.params.code ?? '');
  if (!/^[a-f0-9]{8,64}$/i.test(code)) {
    res.redirect(302, '/app');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.send(await invitePage(code));
  } catch (error) {
    console.error('[invite page]', error.message);
    res.redirect(302, '/app');
  }
});

// Bots that their owners publish for other servers.
app.get('/bots/directory', async (req, res) => {
  if (!publicPageLimit(req, res)) return;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    res.send(await botDirectoryHtml());
  } catch (error) {
    console.error('[bot directory]', error.message);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, '/bots');
  }
});

// Two pages with real text, so a search engine reads them without JavaScript.
for (const content of contentPages()) {
  app.get(content.path, (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.send(content.html);
  });
}

if (fs.existsSync(indexFile)) {
  app.use(
    '/assets',
    express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }),
  );
  app.use(
    express.static(dist, {
      index: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
        // Unhashed pictures and icons keep their name across releases. Let the
        // edge hold a copy for a minute and make browsers revalidate with the
        // ETag, so a deploy that changes the logo or a screenshot shows up
        // instead of a day-old cached copy.
        if (/\.(webp|png|jpe?g|svg|woff2?)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
        }
        if (filePath.endsWith('index.html')) {
          // The page shell changes only at deploy time, so the edge may keep it
          // for a minute. Assets are hashed and cached for a year.
          res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
        }
      },
    }),
  );

  // `/` is the public home page for a visitor, and the app for someone who is
  // already signed in. `/app` always opens the app, so the sign-in screen is
  // one click away from the home page.
  app.get('/app', (_req, res) => {
    setNoIndex(res);
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    sendShell(res);
  });

  app.get('/', async (req, res) => {
    if (String(req.headers.cookie ?? '').includes('cove_session=')) {
      setNoIndex(res);
      res.setHeader('Cache-Control', 'private, no-store');
      sendShell(res);
      return;
    }
    // One visit per browser per day, counted from a salted hash that is never
    // stored. The counter can tell a quiet day from a busy one and nothing else.
    if (!publicPageLimit(req, res, 300)) return;
    const address = req.clientIp || req.socket.remoteAddress || '';
    if (address) {
      const digest = crypto
        .createHash('sha256')
        .update(`${dayKey()}|${address}`)
        .digest('hex')
        .slice(0, 24);
      void bumpOnce('visit', onceKey(dayKey(), digest));
    }

    // The home page shows the official servers. A database that cannot answer
    // must not stop the page: it simply has no pinned list today.
    let pinned = [];
    try {
      pinned = await pinnedServers(4);
    } catch (error) {
      console.error('[landing]', error.message);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600');
    res.send(landingPage(pinned));
  });

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    const html = pageHtml(req.path);
    if (html) {
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      res.type('html').send(html);
      return;
    }
    if (isPrivateAppPath(req.path)) {
      setNoIndex(res);
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      sendShell(res);
      return;
    }
    // A missing file is not a page. A missing page gets a real 404 and useful
    // links, never a 200 copy of the app shell.
    if (path.extname(req.path)) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    setNoIndex(res);
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).type('html').send(notFoundPage());
  });
} else {
  app.get('/', (_req, res) => {
    res
      .type('text/plain')
      .send('Cove API is running. Start the UI with "npm run dev" or build it with "npm run build".');
  });
}

app.use((err, req, res, _next) => {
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
});

await initDb().catch((error) => {
  console.error('[db] cannot reach the database:', error.message);
  console.error('Check DATABASE_URL in .env (Neon Console → Connect).');
  process.exit(1);
});

purgeSessions().catch(() => undefined);
void warmStatusCounts();
await initPolicy().catch(() => undefined);
startMediaPrune();
startRenewalReminders();
startScheduledMessages();
setInterval(() => void purgeSessions().catch(() => undefined), 60 * 60_000).unref();

const server = http.createServer(app);
attachRealtime(server);

server.listen(PORT, HOST, () => {
  console.log(`Cove listening on http://${HOST}:${PORT}`);
  startHelperBot({ port: PORT });
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
