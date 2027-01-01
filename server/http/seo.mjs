// Crawler-facing routes: favicon, sitemap and robots.txt.
import fs from 'node:fs';
import path from 'node:path';
import { all } from '../db.mjs';
import { PUBLIC_ORIGIN, SUPPORT_EMAIL } from '../instance.mjs';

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
  '/bots/directory',
  '/plans',
  '/support',
  '/donate',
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
  '/bots/directory': '0.6',
  '/plans': '0.7',
  '/support': '0.6',
  '/donate': '0.5',
};

/**
 * The served source changes when a page changes. In the deploy image the copy
 * time is the build time, so the sitemap date follows the content instead of a
 * hand-edited string that goes stale.
 */
function fileDate(...names) {
  try {
    const newest = Math.max(
      ...names.map((name) => fs.statSync(path.join(process.cwd(), name)).mtimeMs),
    );
    if (Number.isFinite(newest) && newest > 0) return new Date(newest).toISOString().slice(0, 10);
  } catch {
    /* a source file can be absent in a slim runtime image */
  }
  return null;
}

const CONTENT_LAST_MOD =
  fileDate(
    'server/pages.mjs',
    'server/landing.mjs',
    'server/directory.mjs',
    'server/botDirectory.mjs',
    'server/importPage.mjs',
    'server/publicContentPages.mjs',
    'shared/legal.js',
  ) ?? '2026-12-12';
const DOWNLOAD_LAST_MOD = fileDate('desktop/builds/latest.yml') ?? CONTENT_LAST_MOD;

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function installSeoRoutes(app, { dist }) {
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
          : entry === '/download' || entry === '/bots/directory'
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

  const sendSecurityTxt = (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(
      [
        `Contact: mailto:${SUPPORT_EMAIL}`,
        `Contact: ${PUBLIC_ORIGIN}/contact`,
        'Expires: 2028-01-01T00:00:00.000Z',
        'Preferred-Languages: en',
        `Canonical: ${PUBLIC_ORIGIN}/.well-known/security.txt`,
        'Policy: https://github.com/btwfrost/cove/blob/main/SECURITY.md',
        '',
      ].join('\n'),
    );
  };

  app.get('/.well-known/security.txt', sendSecurityTxt);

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
        'Disallow: /download/exe',
        'Disallow: /download/standard',
        'Disallow: /download/electron',
        'Disallow: /download/rust',
        '',
        `Sitemap: ${PUBLIC_ORIGIN}/sitemap.xml`,
        '',
      ].join('\n'),
    );
  });
}
