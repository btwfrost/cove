// Server-rendered public pages: server directory, server pages, import guide,
// email invite landing page, bot directory and written content pages.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentPages } from '../pages.mjs';
import {
  directoryHtml,
  directoryPage,
  publicServer,
  serverPage,
} from '../directory.mjs';
import { invitePage } from '../invitePage.mjs';
import { botDirectoryHtml } from '../botDirectory.mjs';
import { importPage } from '../importPage.mjs';
import {
  contactPage,
  donatePage,
  legalPage,
  plansPage,
  statusPage,
  supportPage,
} from '../publicContentPages.mjs';
import { statusSnapshot } from '../status.mjs';
import { readToken, userByToken } from '../auth.mjs';
import { publicPageLimit } from './middleware.mjs';

const PUBLIC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHARED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared');
const STATUS_VIEW_JS = fs.readFileSync(path.join(SHARED_DIR, 'statusView.js'), 'utf8');
const PUBLIC_CONTENT_JS = fs.readFileSync(path.join(SHARED_DIR, 'publicContent.js'), 'utf8');

export function installPublicPages(app) {
  // The status view model is shared by the server page, the browser helper and
  // the React page. Serve the one file instead of copying its words.
  app.get('/shared/statusView.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    res.send(STATUS_VIEW_JS);
  });
  app.get('/shared/publicContent.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    res.send(PUBLIC_CONTENT_JS);
  });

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
      res.setHeader(
        'Cache-Control',
        'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
      );
      res.send(await botDirectoryHtml());
    } catch (error) {
      console.error('[bot directory]', error.message);
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, '/bots');
    }
  });

  // Written pages that need no API call. They answer with complete HTML.
  for (const content of contentPages()) {
    app.get(content.path, (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=600');
      res.send(content.html);
    });
  }

  function sendPage(res, html, cache = 'public, max-age=300') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', cache);
    res.send(html);
  }

  // Plans have their own server-rendered page. /pricing is the same page with
  // a canonical address of /plans, so search engines index it only once. A
  // real session gets its current plan and a private response; an expired or
  // junk cookie gets the guest page, not account links. A database error must
  // not turn a signed-in visitor into a cached guest, so keep the account
  // links and the private header when the plan cannot be read.
  async function plans(res, req) {
    const token = readToken(req);
    let user = null;
    let lookupFailed = false;
    if (token) {
      try {
        user = await userByToken(token);
      } catch {
        lookupFailed = true;
      }
    }
    if (lookupFailed) {
      sendPage(res, plansPage({ signedIn: true, planKnown: false }), 'private, no-store');
      return;
    }
    const signedIn = Boolean(user);
    sendPage(
      res,
      plansPage({ signedIn, currentPlan: user?.plan ?? 'free' }),
      signedIn ? 'private, no-store' : 'public, max-age=300',
    );
  }
  app.get('/plans', (req, res, next) => {
    void plans(res, req).catch(next);
  });
  app.get('/pricing', (req, res, next) => {
    void plans(res, req).catch(next);
  });

  app.get('/support', (req, res) => {
    // Old donation return links land on /support. Send them to the gift page.
    if (req.originalUrl.includes('?') && new URLSearchParams(req.originalUrl.split('?')[1]).has('donation')) {
      res.redirect(302, `/donate${req.originalUrl.slice(req.path.length)}`);
      return;
    }
    sendPage(res, supportPage());
  });

  app.get('/donate', (req, res) => {
    sendPage(
      res,
      donatePage({
        donated: req.query?.donation === 'thanks',
        cancelled: req.query?.donation === 'cancelled',
      }),
      'public, max-age=0, s-maxage=60',
    );
  });

  app.get('/contact', (_req, res) => sendPage(res, contactPage()));

  // The status page carries its first snapshot in the HTML and then refreshes
  // itself from /api/status every minute.
  app.get('/status', async (_req, res) => {
    let snapshot = null;
    try {
      snapshot = await statusSnapshot();
    } catch {
      /* the page can still show a checking state */
    }
    sendPage(res, statusPage(snapshot), 'public, max-age=0, s-maxage=30');
  });

  for (const pathname of ['/rules', '/terms', '/privacy']) {
    app.get(pathname, (_req, res) => {
      const html = legalPage(pathname);
      if (!html) {
        res.status(404).type('text/plain').send('Not found');
        return;
      }
      sendPage(res, html);
    });
  }
}
