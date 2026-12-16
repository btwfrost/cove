// Server-rendered public pages: server directory, server pages, import guide,
// email invite landing page, bot directory and written content pages.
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
import { publicPageLimit } from './middleware.mjs';

const PUBLIC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function installPublicPages(app) {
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

  // Two pages with real text, so a search engine reads them without JavaScript.
  for (const content of contentPages()) {
    app.get(content.path, (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=600');
      res.send(content.html);
    });
  }
}
