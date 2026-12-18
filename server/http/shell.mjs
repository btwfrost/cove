// The built app shell: runtime origin replacement and the private-path check
// that keeps app pages out of search results. Public pages are rendered on the
// server before this fallback is reached.
import fs from 'node:fs';
import path from 'node:path';
import {
  ANALYTICS_TAG,
  SITE_ORIGIN,
  analyticsEnabled,
} from '../instance.mjs';

// The app shell is private. These addresses must still answer 200 so the app
// can open, but search engines must not index them or their invite codes.
const PRIVATE_APP_PATH =
  /^\/(?:app|reset|friends|dms|bots|admin|oauth2\/authorize|settings(?:\/.*)?|invite\/[a-zA-Z0-9]+|g\/[0-9a-fA-F-]{36}\/[0-9a-fA-F-]{36}|dm\/[0-9a-fA-F-]{36}|dm-invite\/[A-Za-z0-9_-]{4,64})\/?$/i;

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
    // Replace the official origin at runtime so canonical and share links point
    // at the address this copy really uses.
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

  return { indexFile, shellHtml, isPrivateAppPath, setNoIndex, sendShell };
}
