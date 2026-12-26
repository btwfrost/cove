// Two pages with real text, written on the server so a search engine reads them
// without running JavaScript. They share one small stylesheet, plus the FAQ's
// structured data block and one deferred Umami analytics script.

import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_HOST, PUBLIC_ORIGIN, analyticsScriptTag } from './instance.mjs';
import { readVersionSource } from './versionSource.mjs';

/** Text that goes into a title or an attribute. `page` owns this, not callers. */
function escapeText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ORIGIN = PUBLIC_ORIGIN;
const HOST = PUBLIC_HOST;

/** Release versions come from version.json; other files are synced to it. */
export const VERSIONS = readVersionSource();

/**
 * The newest Windows build that really sits in this checkout. A new release
 * needs no edit here: the page reads the file name and its size.
 */
export function installer() {
  const fallback = { file: `Cove-${VERSIONS.desktop}-setup.exe`, version: VERSIONS.desktop, mb: 117 };
  const dir = path.join(process.cwd(), 'desktop', 'builds');
  // The runtime image carries only latest.yml, not the 117 MB installer. Read
  // the same file the desktop updater reads, so the page cannot point at an
  // older build than the one users receive.
  try {
    const manifest = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
    const version = /^version:\s*['"]?([^'"\s]+)/m.exec(manifest)?.[1];
    const file = /^\s*-\s*url:\s*(Cove-[^\s]+\.exe)/m.exec(manifest)?.[1];
    const size = Number(/^\s*size:\s*(\d+)/m.exec(manifest)?.[1] ?? 0);
    const sha512 = /^\s*sha512:\s*([A-Za-z0-9+/=]+)\s*$/m.exec(manifest)?.[1];
    if (version && file) {
      return {
        file,
        version,
        mb: Math.max(1, Math.ceil(size / 1048576)),
        ...(size > 0 ? { size } : {}),
        ...(sha512 ? { sha512 } : {}),
      };
    }
  } catch {
    // A checkout without the manifest falls back to the files beside it.
  }
  try {
    const files = fs
      .readdirSync(dir)
      .map((name) => ({ name, match: /^Cove-(\d+(?:\.\d+)*)-setup\.exe$/.exec(name) }))
      .filter((entry) => entry.match)
      .map((entry) => ({ name: entry.name, version: entry.match[1] }))
      .sort((a, b) => {
        const left = a.version.split('.').map(Number);
        const right = b.version.split('.').map(Number);
        for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
          const diff = (left[i] ?? 0) - (right[i] ?? 0);
          if (diff !== 0) return diff;
        }
        return 0;
      });
    const newest = files[files.length - 1];
    if (!newest) return fallback;
    const bytes = fs.statSync(path.join(dir, newest.name)).size;
    return {
      file: newest.name,
      version: newest.version,
      mb: Math.ceil(bytes / 1048576),
      size: bytes,
    };
  } catch {
    return fallback;
  }
}

/**
 * The optional Rust preview is a separate side-by-side app. The rolling GitHub
 * release always holds the current installer under a stable asset name, so this
 * link keeps working after an in-app update without a site edit.
 */
export const RUST_PREVIEW = {
  version: VERSIONS.rustDesktop,
  file: `Cove-Rust-Preview-${VERSIONS.rustDesktop}-setup.exe`,
  downloadUrl:
    'https://github.com/btwfrost/cove/releases/download/rust-latest/Cove-Rust-Preview-setup.exe',
};

const STYLE = `
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background: #1e1f22;
        color: #dbdee1;
        font: 16px/1.65 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      }
      a { color: #00a8fc; text-decoration: none; }
      a:hover { color: #6dcfff; }
      header, main, footer { width: min(64rem, 100% - 2.5rem); margin: 0 auto; }
      header {
        display: flex; align-items: center; gap: 0.65rem;
        padding: 1.1rem 0; border-bottom: 1px solid rgba(255,255,255,0.06);
      }
      header img { width: 30px; height: 30px; }
      header .name {
        font-weight: 650; letter-spacing: -0.01em; color: #f8fafc;
        font-size: 1.02rem; line-height: 1;
      }
      header nav { margin-left: auto; font-size: 0.9rem; display: flex; align-items: center; gap: 0.25rem; }
      header nav a {
        color: #9fb0c6; text-decoration: none; padding: 0.5rem 0.7rem; border-radius: 999px;
      }
      header nav a:hover { color: #f8fafc; background: rgba(255,255,255,0.05); }
      header nav a.app { color: #ffffff; background: #5865f2; font-weight: 600; padding: 0.55rem 1rem; }
      header nav a.app:hover { background: #4752c4; color: #ffffff; }
      main { padding: 2.5rem 0 3rem; }
      @media (max-width: 520px) {
        header nav { gap: 0; }
        header nav a.hide-phone { display: none; }
      }
      h1 { font-size: clamp(1.9rem, 5vw, 2.6rem); line-height: 1.15; margin: 0 0 1rem; color: #f8fafc; }
      h2 { font-size: 1.2rem; margin: 2rem 0 0.5rem; color: #f8fafc; }
      p, li { color: #b5bac1; }
      .lede { font-size: 1.1rem; color: #b5bac1; }
      .card {
        border: 1px solid #3f4147; border-radius: 8px; padding: 1rem 1.25rem;
        background: #2b2d31; margin: 1.5rem 0;
      }
      footer {
        padding: 1.5rem 0 3rem; border-top: 1px solid #3f4147;
        font-size: 0.9rem; color: #949ba4;
      }
      footer a { color: #949ba4; text-decoration: none; }
      footer a:hover { color: #c9cdfb; }
      footer ul { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; }
      .skip-link {
        position: absolute; left: 1rem; top: -4rem; z-index: 100;
        background: #5865f2; color: #ffffff; padding: 0.6rem 1rem; border-radius: 6px;
        font-weight: 600;
      }
      .skip-link:focus { top: 1rem; color: #ffffff; }
      main:focus { outline: none; }
      a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible {
        outline: 2px solid #8ea0ff; outline-offset: 2px;
      }
    `;

const HEADER = `
    <header>
      <img src="/logo.svg?v=2" alt="Cove logo" width="32" height="32" />
      <a class="name" href="/">Cove</a>
      <nav>
        <a href="/servers" class="hide-phone">Servers</a>
        <a href="/about" class="hide-phone">About</a>
        <a href="/faq" class="hide-phone">Questions</a>
        <a href="/app" class="app">Open Cove</a>
      </nav>
    </header>`;

// Plans, support, donate, status, contact and legal pages share one small top
// bar. The links have a name so a screen reader and a check can find them.
const PUBLIC_HEADER = `
    <header class="p-top">
      <div class="p-top-in">
        <a class="p-back" href="/">← Back to Cove</a>
        <nav class="p-nav" aria-label="Cove pages">
          <a href="/plans">Plans</a>
          <a href="/donate">Donate</a>
          <a href="/support">Support</a>
          <a class="p-logo" href="/" aria-label="Cove home"><img src="/logo.svg?v=2" alt="" width="26" height="26" /></a>
        </nav>
      </div>
    </header>`;

/*
 * The home page carries its own header and footer. It has one job: show the
 * product and offer two ways in. The signed-in app and the legal pages keep the
 * smaller chrome above, so nothing here changes them.
 */
const LANDING_HEADER = `
    <header class="l-bar">
      <div class="l-bar-in">
        <a class="l-brand" href="/" aria-label="Cove home">
          <img src="/logo.svg?v=2" alt="" width="30" height="30" />
          <span>Cove</span>
        </a>
        <nav class="l-nav" aria-label="Main">
          <a href="#why">Why Cove</a>
          <a href="#servers">Servers</a>
          <a href="#features">Features</a>
          <a href="#compare">Compare</a>
          <a href="/servers">Directory</a>
          <a href="#questions">Questions</a>
          <a href="/plans">Plans</a>
          <a href="/support">Support</a>
        </nav>
        <div class="l-bar-cta">
          <a class="l-signin" href="/donate">Donate</a>
          <a class="l-signin" href="/app">Sign in</a>
          <a class="l-btn l-btn-primary l-btn-sm" href="/app?mode=register">Create free account</a>
        </div>
      </div>
    </header>`;

const LANDING_FOOTER = `
    <footer class="l-foot" id="footer">
      <div class="l-foot-top">
        <div class="l-foot-brand">
          <a class="l-brand" href="/">
            <img src="/logo.svg?v=2" alt="" width="30" height="30" />
            <span>Cove</span>
          </a>
          <p>Chat and voice for friends, clubs and small teams. Use it free at
          ${HOST}, or run your own copy. Open source and light enough for one small
          machine.</p>
        </div>
        <nav class="l-foot-cols" aria-label="Footer">
          <div>
            <h2>Product</h2>
            <ul>
              <li><a href="/app?mode=register">Create free account</a></li>
              <li><a href="/download">Download for Windows</a></li>
              <li><a href="/download/rust">Rust Preview (optional)</a></li>
              <li><a href="/discord-alternative">Discord alternative</a></li>
              <li><a href="/import">Move from Discord</a></li>
              <li><a href="/servers">Public server list</a></li>
              <li><a href="/bots">Bots for developers</a></li>
              <li><a href="#features">Features</a></li>
              <li><a href="#compare">Compare</a></li>
            </ul>
          </div>
          <div>
            <h2>Company</h2>
            <ul>
              <li><a href="/about">About</a></li>
              <li><a href="/plans">Plans</a></li>
              <li><a href="/donate">Donate</a></li>
              <li><a href="/support">Support</a></li>
              <li><a href="/contact">Contact</a></li>
              <li><a href="https://github.com/btwfrost/cove">Source code</a></li>
              <li><a href="/faq">Questions</a></li>
            </ul>
          </div>
          <div>
            <h2>Legal</h2>
            <ul>
              <li><a href="/terms">Terms</a></li>
              <li><a href="/privacy">Privacy</a></li>
              <li><a href="/rules">Rules</a></li>
            </ul>
          </div>
          <div>
            <h2>Status</h2>
            <ul>
              <li><a href="/status">Service status</a></li>
            </ul>
            <p class="l-foot-note">Live health of the app, the database and voice.</p>
          </div>
        </nav>
      </div>
      <div class="l-foot-bottom">
        <p>© 2026 Cove. Code under the MIT licence.</p>
        <p class="l-foot-made">Made for small communities.</p>
      </div>
    </footer>`;

const FOOTER = `
      <footer>
        <ul>
          <li><a href="/">Open Cove</a></li>
          <li><a href="/about">About</a></li>
          <li><a href="/faq">Questions</a></li>
          <li><a href="/discord-alternative">Discord alternative</a></li>
          <li><a href="/import">Import from Discord</a></li>
          <li><a href="/servers">Public servers</a></li>
          <li><a href="/rules">Rules</a></li>
          <li><a href="/terms">Terms</a></li>
          <li><a href="/privacy">Privacy</a></li>
          <li><a href="/plans">Plans</a></li>
          <li><a href="/donate">Donate</a></li>
          <li><a href="/support">Support</a></li>
          <li><a href="/contact">Contact</a></li>
          <li><a href="/status">Status</a></li>
          <li><a href="https://github.com/btwfrost/cove">Source on GitHub</a></li>
        </ul>
        <p>Cove is open source under the MIT licence.</p>
      </footer>`;

export function page({
  title,
  description,
  path,
  canonical = path,
  body,
  jsonLd,
  image = '/og.png',
  imageAlt = 'Cove, a calm chat and voice app for small groups',
  imageWidth = 1200,
  imageHeight = 630,
  imageType = 'image/png',
  preload = '',
  css = '',
  head = '',
  chrome = 'default',
  robots = 'index, follow, max-image-preview:large',
  structuredData = true,
}) {
  const url = `${ORIGIN}${canonical}`;
  const header =
    chrome === 'landing' ? LANDING_HEADER : chrome === 'public' ? PUBLIC_HEADER : HEADER;
  const footer = chrome === 'landing' ? LANDING_FOOTER : FOOTER;
  const pageSchema = jsonLd ?? (structuredData
    ? JSON.stringify(
        {
          '@context': 'https://schema.org',
          '@type': 'WebPage',
          name: title,
          description,
          url,
          inLanguage: 'en',
          isPartOf: { '@type': 'WebSite', name: 'Cove', url: `${ORIGIN}/` },
        },
        null,
        2,
      ).replace(/</g, '\\u003c')
    : null);
  // A server name or a blurb can hold any character, so the page escapes the
  // two values that reach <title> and the meta attributes.
  const safeTitle = escapeText(title);
  const safeDescription = escapeText(description);
  const analytics = analyticsScriptTag();
  return `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>${safeTitle}</title>
    <meta name="description" content="${safeDescription}" />
    <link rel="canonical" href="${url}" />
    <meta name="robots" content="${robots}" />
    <meta name="theme-color" content="#1e1f22" />
    <meta property="og:site_name" content="Cove" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${url}" />
    <meta property="og:title" content="${safeTitle}" />
    <meta property="og:description" content="${safeDescription}" />
    <meta property="og:image" content="${ORIGIN}${image}" />
    <meta property="og:image:secure_url" content="${ORIGIN}${image}" />
    <meta property="og:image:alt" content="${imageAlt}" />
    <meta property="og:image:type" content="${imageType}" />
    <meta property="og:image:width" content="${imageWidth}" />
    <meta property="og:image:height" content="${imageHeight}" />
    <meta property="og:locale" content="en_GB" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${safeTitle}" />
    <meta name="twitter:description" content="${safeDescription}" />
    <meta name="twitter:image" content="${ORIGIN}${image}" />
    <meta name="twitter:image:alt" content="${imageAlt}" />
    <link rel="icon" type="image/svg+xml" href="/logo.svg?v=2" />${preload ? `\n    <link rel="preload" as="image" href="${preload}" fetchpriority="high" />` : ''}
    <style>${STYLE}${css}</style>${head ? `\n    ${head}` : ''}${pageSchema ? `\n    <script type="application/ld+json">\n${pageSchema}\n    </script>` : ''}${analytics ? `\n    ${analytics}` : ''}
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to content</a>${header}
    <main id="main" tabindex="-1">
${body}
    </main>${footer}
  </body>
</html>
`;
}

const ABOUT = `
      <h1>Cove is a small, calm place to talk</h1>
      <p class="lede">
        Cove is an open source chat and voice app. It gives you servers, text channels, roles,
        direct messages, screen share and live voice rooms. It is built to do those things well,
        not to do everything.
      </p>

      <h2>What you get</h2>
      <p>
        Sign up with a username and a password, make a server, and invite people with a code, or
        list the server in the public directory when you want new people to find it.
        Channels keep conversations apart. Roles decide who may invite, remove messages or change
        a channel. Direct messages and friend requests work for two people who want a quiet room.
        Voice rooms hold up to eight people, and any of them can share a screen.
      </p>

      <h2>Who runs it</h2>
      <p>
        One person runs this instance, <a href="${ORIGIN}">${HOST}</a>. The same person answers
        the         contact form, reads the reports and pays the bill. There is no company behind Cove;
        optional Plus and Pro plans help pay for it. The code is public, so you can read exactly
        what the server does with your messages.
      </p>

      <h2>Why voice is cheap here</h2>
      <p>
        Voice in Cove goes straight from one browser to the other. That is called peer to peer. The
        Cove app server passes only small setup notes, so it never carries the audio and there is
        no per-minute charge. When two networks block the direct path, a TURN relay carries the
        call and it still connects.
      </p>
      <p>
        The trade is simple: a room holds eight people, because each browser sends its audio to the
        other seven. That keeps quality high and delay low. When two networks block the direct path,
        Cove uses a TURN relay, and the call still works.
      </p>

      <h2>The licence</h2>
      <p>
        Cove is released under the MIT licence. You may read the code, change it, and run your own
        copy. Keep the copyright notice. The licence covers the code, not the Cove name or the
        logo, so please give your own copy its own name.
      </p>

      <h2>What Cove does not do</h2>
      <p>
        Cove has no app store listing, no Nitro-style extras, no animated stickers and no bot marketplace.
        It has no advertising and no tracker that follows you to other sites. It loads a cookie-free Umami analytics script to count page views. It does not sell data.
        It also does not pretend to be a large company: a small app runs the live site, so a long
        outage is possible and you should not use Cove as the only copy of anything you care about.
      </p>

      <h2>How it is built</h2>
      <p>
        The web app is React and TypeScript. The server is Node with Express, a WebSocket for live
        events, and PostgreSQL for messages and accounts. Pictures and clips live in Cove's own
        object storage. A service worker keeps the page shell on your disk, so a second visit opens
        quickly.
      </p>

      <h2>If something goes wrong</h2>
      <p>
        Use the report button on a message or in a conversation, or the
        <a href="/contact">contact page</a>. The operator reads both. Security reports are welcome
        and are read before anything else. The <a href="/status">status page</a> shows whether the
        app, the database and voice are up.
      </p>
      <div class="card">
        <p>
          Ready to look around? <a href="/">Open Cove</a>. The
          <a href="/faq">questions page</a> answers the common ones.
        </p>
      </div>
`;

const DOWNLOAD = `
      <h1>Cove for Windows</h1>
      <p class="lede">
        One installer. The app updates itself after that, so you never download a second file.
      </p>

      <div class="card">
        <p>
          <a href="/download/windows">
            Download Cove for Windows
          </a>
        </p>
        <p>About __MB__ MB. Windows 10 or 11, 64-bit.</p>
      </div>

      <h2>Optional: try Cove Rust Preview</h2>
      <div class="card">
        <p>
          <a href="/download/rust">
            Download Cove Rust Preview (optional)
          </a>
        </p>
        <p>
          A preview of the new Rust desktop app, version ${RUST_PREVIEW.version}. It installs alongside the
          standard app as <strong>Cove Rust Preview</strong>, so it does not replace Cove.
          It updates itself from inside the app on its own preview channel. The standard
          Windows app above stays the default.
        </p>
      </div>

      <h2>What the app is</h2>
      <p>
        The Windows app is the same Cove you know from the browser, in its own window. It keeps you
        signed in, gives voice calls and screen share a stable home, and shows a notice when
        someone calls you or sends a direct message while the window is closed.
      </p>

      <h2>Before you run it</h2>
      <p>
        The build is not signed with a paid certificate, so Windows SmartScreen shows a warning on
        the first install. Choose <strong>More info</strong>, then <strong>Run anyway</strong>. This
        happens once. The app comes from the project's own repository, and the source is public.
      </p>

      <h2>Updates come from inside the app</h2>
      <p>
        Fifteen seconds after it starts, every hour after that, and when you come back to the app
        after an hour, it asks whether a newer build exists. If one does, it downloads it in the
        background and asks you to restart. The Cove menu has <strong>Check for updates</strong> if
        you want to look now. You never fetch an installer by hand, and nothing else has to be
        installed first. Cove Rust Preview uses the same self-update flow on its own preview
        channel, separately from the standard app.
      </p>

      <h2>Questions</h2>
      <h2>Do I need an account?</h2>
      <p>
        Yes. Make one in the app or on the site with a username and a password. It is free, and the
        same account works in both places.
      </p>
      <h2>Is there a Mac or Linux version?</h2>
      <p>
        Not yet. The web app works in any modern browser on those systems, and it has the same
        channels, voice rooms and screen share. Only the window and the closed-app notices are
        missing.
      </p>
      <h2>Is it free?</h2>
      <p>
        Yes. The app and site are free to use. Plus and Pro add more servers and a profile badge;
        there is no message limit to buy. The code is open source under the MIT licence, so you
        can read what it does.
      </p>
      <div class="card">
        <p>
          Prefer the browser? <a href="/">Open Cove</a>. More about the project is on the
          <a href="/about">about page</a>, the <a href="/discord-alternative">Discord
          comparison</a> explains the differences, and the <a href="/faq">questions page</a>
          answers the rest.
        </p>
      </div>
`;

const GUIDE = `
      <h1>A free Discord alternative for small groups</h1>
      <p class="lede">
        Cove is a free chat and voice service at <a href="${ORIGIN}">${HOST}</a>, and
        an open source app you can run yourself. It is made for a club, a class, a project
        team or a group of friends that wants one calm place to talk, without a large public
        network or a paywall. This page explains what it keeps, where it differs from
        Discord, and how to move a small group.
      </p>

      <h2>What Cove keeps</h2>
      <p>
        The everyday parts of a small Discord server are here. You can make a server, sort
        text and voice channels into folders, and give each role its own access. Replies,
        threads, message search, reactions, pictures, GIFs and short clips work in text
        channels. Direct messages, friend requests, blocking and reporting cover the
        one-to-one side.
      </p>
      <ul>
        <li>Servers, text channels, voice rooms and folders</li>
        <li>Roles, per-channel permissions, invites and slow mode</li>
        <li>Replies, threads, search, reactions and message editing</li>
        <li>Server events with RSVPs, custom server banners, stickers and a soundboard</li>
        <li>Stage channels with speakers, listeners, raised hands and moderator controls</li>
        <li>Server onboarding with rules, join questions and membership screening</li>
        <li>Up to eight people in a peer-to-peer voice room, with screen share</li>
        <li>Direct messages, calls, friends, blocking and reports</li>
        <li>A Windows app that updates itself, and the same app in a browser</li>
      </ul>

      <h2>Where Cove is different</h2>
      <p>
        Discord is a large public network. Cove is one small app that one person can run.
        Voice goes straight between browsers instead of through a media server, so a long
        call does not add a per-minute bill. The code is MIT licensed, which means you can
        read it, change it and run your own copy.
      </p>
      <p>
        The trade is size and polish. Cove has a small public server directory, and a
        server appears there only when its owner lists it. There is no bot marketplace,
        no automatic import from Discord, and no Nitro-style extras. It also has no native
        phone app; the browser works on a phone. Those limits keep the app small and the live
        site cheap to run.
      </p>

      <h2>Who it fits</h2>
      <p>
        Cove fits a group that wants a private, quiet room and already knows who is coming.
        It is a good fit for a club, a small team, a study group or a circle of friends. It
        is not a good fit if you need a public community with thousands of members, a large
        bot ecosystem or an official mobile app.
      </p>

      <h2>How to move a small group</h2>
      <ol>
        <li>Make a free account at <a href="${ORIGIN}/app?mode=register">${HOST}</a>. No phone number is needed.</li>
        <li>Name your server, then add a text channel and a voice room. The starter server already has both.</li>
        <li>Invite one person with a code, and give them a role when you know what they need.</li>
        <li>Copy the conversations that matter, or start fresh. Cove does not import a Discord server for you.</li>
        <li>Keep both rooms open for a week. Move when the group is ready, not before.</li>
      </ol>

      <h2>What you give up</h2>
      <ul>
        <li>
          Small reach: a server is private until its owner lists it in the
          <a href="/servers">public directory</a>, and the list is for small communities.
        </li>
        <li>No automatic Discord import, so old messages stay on Discord.</li>
        <li>No native iPhone or Android app; use the browser on a phone.</li>
        <li>No bot marketplace or animated stickers.</li>
        <li>No promise of a large company: one person runs the live site.</li>
      </ul>

      <h2>Is Cove a drop-in replacement for Discord?</h2>
      <p>
        No. It covers the core chat and voice features, but the two services are not
        identical. A large public server, an official mobile app and a bot marketplace are
        not part of Cove. For a small private group, those absences are the point.
      </p>

      <h2>Can I run my own Cove server?</h2>
      <p>
        The MIT licence lets you. The repository includes a self-hosting guide with
        Docker Compose, a manual Node/Postgres install and Fly.io steps. You need Node,
        PostgreSQL and a host that keeps a WebSocket open. A small machine is enough,
        because audio does not go through the server.
      </p>

      <h2>Is it really free?</h2>
      <p>
        Yes. The free plan has no message limit to buy. Plus and Pro add more servers and a
        profile badge. The live site has technical limits: eight people per voice room, pictures
        and files up to 10 MB, clips up to 8 MB, and rate limits that stop floods. The
        <a href="/faq">questions page</a> lists them.
      </p>

      <div class="card">
        <p>
          Try it with one small server. <a href="/app?mode=register">Create a free
          account</a>, or read the
          <a href="/faq">questions</a> and the <a href="/download">Windows download</a>
          first. The <a href="/about">about page</a> explains who runs the site.
        </p>
      </div>
`;

const GUIDE_JSON_LD = JSON.stringify(
  {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Article',
        headline: 'A free Discord alternative for small groups',
        description:
          'How the hosted Cove service compares with Discord for a small private group: the core chat and voice features, the real limits, and how to move.',
        datePublished: '2026-12-12',
        dateModified: '2026-12-12',
        inLanguage: 'en',
        image: `${ORIGIN}/og.png`,
        mainEntityOfPage: `${ORIGIN}/discord-alternative`,
        author: { '@type': 'Organization', name: 'Cove', url: `${ORIGIN}/` },
        publisher: {
          '@type': 'Organization',
          name: 'Cove',
          url: `${ORIGIN}/`,
          logo: { '@type': 'ImageObject', url: `${ORIGIN}/icon-512.png` },
        },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${ORIGIN}/` },
          {
            '@type': 'ListItem',
            position: 2,
            name: 'Discord alternative',
            item: `${ORIGIN}/discord-alternative`,
          },
        ],
      },
    ],
  },
  null,
  2,
).replace(/</g, '\\u003c');

const FAQ_ITEMS = [
  {
    q: 'Is Cove free to use?',
    a: [
      'Yes. The core features are free: servers, channels, roles, direct messages, voice rooms, screen share and the Windows app. Plus and Pro add more servers and a profile badge. There is no message limit you can buy your way out of, and no advertising.',
      'The live site runs on a small set of machines. Voice is peer to peer, so a long call does not add a per-minute bill.',
    ],
  },
  {
    q: 'Is Cove open source?',
    a: [
      'Yes. The server, the web app, the deploy files and the smoke tests are public under the MIT licence at github.com/btwfrost/cove. You can read what happens to a message, change the code, and run your own copy.',
      'The name and the logo are not part of the licence. If you run a copy, give it another name.',
    ],
  },
  {
    q: 'Can I run my own Cove server?',
    a: [
      'The licence lets you. The repository includes a self-hosting guide with Docker Compose, a manual Node/Postgres install and Fly.io steps.',
      'You need Node, PostgreSQL and a host that can keep a WebSocket open. A small machine is enough, because audio does not go through the server.',
    ],
  },
  {
    q: 'Can I find a server without an invite?',
    a: [
      'Yes. The <a href="/servers">public server directory</a> lists the servers that their owners chose to show. Open one and you join it with your account; no invite code is needed.',
      'A server that is not listed stays private: it takes an invite code to enter. Only the owner can list a server. The operator can remove a listing, and a removed server stays off the list until the operator restores it. The listing never shows channels or messages.',
    ],
  },
  {
    q: 'How good is the voice, and how many people fit in a room?',
    a: [
      'Voice goes straight between browsers, so the delay is one hop, not two. You can pick 24, 32 or 48 kbps in Account, and a noise gate cuts background hiss when you are not talking.',
      'A room holds eight people. That limit keeps the upload from each browser small and the quality high. When a network blocks the direct path, Cove uses a TURN relay and the call still connects.',
    ],
  },
  {
    q: 'What does Cove store about me?',
    a: [
      'Your username, a hashed password, your profile text and picture, your messages, your pictures and your sign-in sessions. If you turn on two-factor sign-in, Cove keeps a secret for your authenticator app and hashed recovery codes.',
      'There is no advertising tracker. Cove loads Umami analytics from stats.pastesite.com to count page views; it sets no cookies and is not used for ads. Messages sit in the PostgreSQL database used by this Cove instance. The privacy notice lists each item and how long it stays.',
    ],
  },
  {
    q: 'Can I delete my data?',
    a: [
      'Yes. You can delete a message, a picture or your account. Ask through the contact page and the operator answers a data request: a copy of what is held, or deletion of the account.',
      'A server owner can also set an old-message limit of 30, 90 or 365 days, and Cove then removes older messages in that server by itself.',
    ],
  },
  {
    q: 'How does the Windows app update itself?',
    a: [
      'Install it once. After that the app checks for a new build 15 seconds after it starts, every hour, and when you come back to it after an hour. It downloads in the background and offers Restart now. The Cove menu has a Check for updates item.',
      'The optional Cove Rust Preview installs alongside the standard app as a separate app, updates itself from its own preview channel, and does not replace Cove. The standard Windows app stays the default download.',
      'The build is not signed with a paid certificate, so the first install asks SmartScreen for More info, then Run anyway. Later updates arrive inside the app, from the project repository, not from a store.',
    ],
  },
  {
    q: 'Why do I see a slow-mode message or a rate limit?',
    a: [
      'A channel owner can turn on slow mode: off, 5, 10, 30 or 60 seconds between messages. It keeps a busy channel readable. The server answers with the number of seconds to wait, and your text stays in the box.',
      'The server also limits requests per visitor: 600 reads and 120 writes a minute, 12 messages in ten seconds, and 20 picture uploads an hour. Normal talk never reaches these numbers. They exist to stop floods and scrapers.',
    ],
  },
  {
    q: 'How do I report abuse?',
    a: [
      'Use the report button on the message or in the conversation. Pick a reason, add a note if you want, and send it. The operator sees the message, the person and your note in a private inbox, and nobody else can read it.',
      'For anything urgent, or for a security problem, use the contact page. Reports about a child, a threat or a crime are read first.',
    ],
  },
];

const FAQ_BODY = `
      <h1>Questions about Cove</h1>
      <p class="lede">
        Short answers about cost, the licence, voice, privacy, the Windows app and the limits. If
        your question is missing, <a href="/contact">send it</a>.
      </p>
${FAQ_ITEMS.map(
  (item) => `      <h2>${item.q}</h2>\n${item.a.map((text) => `      <p>${text}</p>`).join('\n')}`,
).join('\n')}
`;

const FAQ_JSON_LD = JSON.stringify(
  {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: FAQ_ITEMS.map((item) => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: { '@type': 'Answer', text: item.a.join(' ') },
    })),
  },
  null,
  2,
).replace(/</g, '\\u003c');

function downloadJsonLd(build) {
  return JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: 'Cove for Windows',
      applicationCategory: 'CommunicationApplication',
      operatingSystem: 'Windows 10, Windows 11',
      description:
        'The Windows app for Cove, a free and open source chat and voice service for small groups.',
      softwareVersion: build.version,
      downloadUrl: `${ORIGIN}/download/windows`,
      fileSize: `${build.mb}MB`,
      screenshot: `${ORIGIN}/landing-app.webp?v=2`,
      license: 'https://github.com/btwfrost/cove/blob/main/LICENSE',
      codeRepository: 'https://github.com/btwfrost/cove',
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    },
    null,
    2,
  ).replace(/</g, '\\u003c');
}

export function contentPages() {
  return [
    {
      path: '/about',
      html: page({
        path: '/about',
        title: 'About Cove — free hosted chat and voice, run by one person',
        description:
          'What Cove is, how to use the hosted service, who runs it, why peer-to-peer voice stays cheap, what the MIT licence allows, and how to report a problem.',
        body: ABOUT,
      }),
    },
    {
      path: '/discord-alternative',
      html: page({
        path: '/discord-alternative',
        title: 'Free hosted Discord alternative for small groups — Cove',
        description:
          'Cove is a free hosted Discord alternative for small private groups. Use it in your browser, compare chat, voice, roles and search, see limits, and learn how to move.',
        body: GUIDE,
        jsonLd: GUIDE_JSON_LD,
      }),
    },
    (() => {
      const build = installer();
      return {
        path: '/download',
        html: page({
          path: '/download',
          title: 'Download Cove for Windows — free, self-updating app',
          description: `Download Cove for Windows 10 or 11, 64-bit, about ${build.mb} MB. One installer, then the free open source app updates itself in the background.`,
          body: DOWNLOAD.replace(/__EXE__/g, build.file).replace(/__MB__/g, String(build.mb)),
          jsonLd: downloadJsonLd(build),
        }),
      };
    })(),
    {
      path: '/faq',
      html: page({
        path: '/faq',
        title: 'Cove questions — cost, privacy, voice and the Windows app',
        description:
          'Answers about Cove: free use, the open source licence, self-hosting, voice quality, what is stored, deletion, self-updates, rate limits and reporting abuse.',
        body: FAQ_BODY,
        jsonLd: FAQ_JSON_LD,
      }),
    },
  ];
}

const NOT_FOUND_BODY = `
      <h1>That page is not here</h1>
      <p class="lede">
        The address may be old, or a letter may be missing. These pages are the way back.
      </p>
      <div class="card">
        <p>
          <a href="/">Cove home</a> · <a href="/app">Open the app</a> ·
          <a href="/faq">Questions</a> · <a href="/download">Windows download</a>
        </p>
        <p>
          Looking for a server or a conversation? Open the app and use an invite code, the
          <a href="/servers">public server list</a> or the direct message link that brought you here.
        </p>
      </div>
`;

/** A real 404 page. Search engines must not see a 200 for a missing address. */
export function notFoundPage() {
  return page({
    path: '/404',
    title: 'Page not found — Cove',
    description: 'That Cove page is not here. Use the links to return to the home page, the app or the help pages.',
    body: NOT_FOUND_BODY,
    robots: 'noindex, follow',
    structuredData: false,
  });
}
