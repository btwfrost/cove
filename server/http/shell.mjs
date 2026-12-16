// The built app shell: runtime origin replacement, per-page metadata and the
// private-path check that keeps app pages out of search results.
import fs from 'node:fs';
import path from 'node:path';
import {
  ANALYTICS_TAG,
  PUBLIC_ORIGIN,
  SITE_ORIGIN,
  analyticsEnabled,
} from '../instance.mjs';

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

export function createShell({ dist }) {
  const indexFile = path.join(dist, 'index.html');
  const analyticsOn = analyticsEnabled();
  let shellHtml = null;
  try {
    shellHtml = fs.readFileSync(indexFile, 'utf8');
    // The shell is built once, but the same image can run at any public origin.
    // Replace the official origin at runtime so canonical, share and noscript
    // links point at the address this copy really uses.
    if (SITE_ORIGIN) shellHtml = shellHtml.replaceAll('https://covevoice.com', SITE_ORIGIN);
    if (!analyticsOn) shellHtml = shellHtml.replace(ANALYTICS_TAG, '');
  } catch {
    // No build on disk; express.static below serves what exists.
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
      .replace(
        /(<meta\s+name="robots" content=")[^"]*(")/,
        '$1index, follow, max-image-preview:large$2',
      )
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

  return { indexFile, shellHtml, isPrivateAppPath, setNoIndex, sendShell, pageHtml };
}
