// Small page that gives the desktop sign-in window a real origin for the
// Turnstile widget and posts only a one-use token to its parent.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { turnstileEnabled, turnstileSiteKey } from '../turnstile.mjs';

const EMBED_JS_PATHS = ['dist/turnstile-embed.js', 'public/turnstile-embed.js'];

export function installTurnstileEmbed(app) {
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
        'connect-src https://challenges.cloudflare.com',
        'frame-src https://challenges.cloudflare.com',
        "base-uri 'none'",
        "form-action 'none'",
        // Electron uses a file:// parent; Tauri uses http://tauri.localhost on
        // Windows. CSP `*` does not match a file ancestor, so name each parent.
        "frame-ancestors 'self' file: http://tauri.localhost https://tauri.localhost tauri://localhost",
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
  app.get('/turnstile-embed.js', (_req, res, next) => {
    for (const relative of EMBED_JS_PATHS) {
      try {
        const body = readFileSync(path.resolve(process.cwd(), relative), 'utf8');
        res.removeHeader('X-Frame-Options');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'no-store');
        res.type('application/javascript').send(body);
        return;
      } catch {
        /* try the next build layout */
      }
    }
    next();
  });
}
