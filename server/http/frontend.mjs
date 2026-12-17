// Built frontend delivery: service worker, hashed assets, the app shell and
// the public home page, plus the final catch-all and 404 page.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { pinnedServers } from '../directory.mjs';
import { landingPage } from '../landing.mjs';
import { notFoundPage } from '../pages.mjs';
import { bumpOnce, dayKey, onceKey } from '../metrics.mjs';
import { createShell } from './shell.mjs';
import { publicPageLimit } from './middleware.mjs';
import { PUBLIC_CSS_FILE, PUBLIC_CSS_VERSION } from '../publicCss.mjs';

export function installServiceWorkerRoute(app, { dist }) {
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
}

export function installFrontendRoutes(app, { dist }) {
  const { indexFile, isPrivateAppPath, setNoIndex, sendShell } = createShell({ dist });

  if (fs.existsSync(indexFile)) {
    // Only the versioned CSS URL gets a long immutable cache. A bare request
    // to /public-pages.css revalidates, so an old link never stays stale.
    app.get('/public-pages.css', (req, res, next) => {
      if (!PUBLIC_CSS_FILE) return next();
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.setHeader(
        'Cache-Control',
        String(req.query?.v ?? '') === PUBLIC_CSS_VERSION
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
      );
      res.sendFile(PUBLIC_CSS_FILE);
    });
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
            res.setHeader(
              'Cache-Control',
              'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
            );
          }
          if (filePath.endsWith('index.html')) {
            // The page shell changes only at deploy time, so the edge may keep it
            // for a minute. Assets are hashed and cached for a year.
            res.setHeader(
              'Cache-Control',
              'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
            );
          }
          if (/^public-[a-z-]+\.js$/.test(path.basename(filePath))) {
            // Public page helpers keep their names across deploys. Make the
            // browser revalidate them so old cached HTML cannot run stale code.
            res.setHeader(
              'Cache-Control',
              'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
            );
          }
        },
      }),
    );

    // `/` is the public home page for a visitor, and the app for someone who is
    // already signed in. `/app` always opens the app, so the sign-in screen is
    // one click away from the home page.
    app.get('/app', (_req, res) => {
      setNoIndex(res);
      res.setHeader(
        'Cache-Control',
        'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
      );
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
      if (isPrivateAppPath(req.path)) {
        setNoIndex(res);
        res.setHeader(
          'Cache-Control',
          'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
        );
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
}
