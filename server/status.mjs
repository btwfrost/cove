import fs from 'node:fs';
import path from 'node:path';
import { all, one } from './db.mjs';
import { voiceRooms } from './rooms.mjs';
import { connectionCount } from './realtime.mjs';

/** Read once at boot: package.json does not change while the server runs. */
const version = (() => {
  try {
    const file = path.join(process.cwd(), 'package.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const startedAt = Date.now();
const DB_TIMEOUT_MS = 2000;
const UPDATES_TTL_MS = 10 * 60 * 1000;
const UPDATES_URL = 'https://api.github.com/repos/btwfrost/cove/releases/latest';

/** Adds a timeout to any promise so a slow database cannot hang a route. */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(fallback);
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function counts() {
  const [users, guilds, messages] = await Promise.all([
    one('SELECT count(*)::int AS n FROM users'),
    one('SELECT count(*)::int AS n FROM guilds'),
    one('SELECT count(*)::int AS n FROM messages'),
  ]);
  return {
    users: Number(users?.n ?? 0),
    guilds: Number(guilds?.n ?? 0),
    messages: Number(messages?.n ?? 0),
  };
}

/**
 * Public health answer for monitors and the status page. No secrets, no
 * hostnames: only whether the database answers and how busy the app is.
 */
export async function statusHandler(_req, res) {
  const empty = { users: 0, guilds: 0, messages: 0 };
  const data = await withTimeout(counts(), DB_TIMEOUT_MS, null);
  const database = data ? 'up' : 'down';

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: database === 'up',
    version,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    database,
    data: data ?? empty,
    socket: { connections: connectionCount() },
    voiceRooms: voiceRooms.size,
    checkedAt: Date.now(),
  });
}

let updatesCache = { at: 0, body: { version: null } };

const BUILD_DIR = path.join(process.cwd(), 'desktop', 'builds');

/** Installer files that are really in this checkout. */
function builtVersions() {
  try {
    return fs
      .readdirSync(BUILD_DIR)
      .map((file) => /^Cove-(\d+(?:\.\d+)*)-setup\.exe$/.exec(file)?.[1])
      .filter(Boolean)
      .sort((a, b) => {
        const left = a.split('.').map(Number);
        const right = b.split('.').map(Number);
        for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
          const diff = (left[i] ?? 0) - (right[i] ?? 0);
          if (diff !== 0) return diff;
        }
        return 0;
      });
  } catch {
    return [];
  }
}

function newerThan(left, right) {
  const a = String(left).split('.').map(Number);
  const b = String(right).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

function installerUrl(version) {
  if (!version) return 'https://github.com/btwfrost/cove/releases/latest';
  // A release can go out before its Windows build is uploaded. The link then
  // points at the newest installer that exists, so nobody gets a 404.
  const built = builtVersions();
  const use = built.includes(version) ? version : built[built.length - 1];
  if (!use) return 'https://github.com/btwfrost/cove/releases/latest';
  return `https://github.com/btwfrost/cove/raw/main/desktop/builds/Cove-${use}-setup.exe`;
}

/** The newest GitHub release, trimmed to what the app shows. Cached 10 minutes. */
export async function updatesHandler(_req, res) {
  res.setHeader('Cache-Control', 'public, max-age=300');

  if (Date.now() - updatesCache.at < UPDATES_TTL_MS) {
    res.json(updatesCache.body);
    return;
  }

  let body = { version: null };
  try {
    const response = await fetch(UPDATES_URL, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'Cove' },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const release = await response.json();
      const tag = String(release?.tag_name ?? '').replace(/^v/, '');
      if (tag) {
        // A release can lag the code. Never tell an app that it is newer than
        // the version this server runs.
        const newest = newerThan(tag, version) ? tag : version;
        const fresh = newest === tag;
        body = {
          version: newest,
          name: (fresh ? String(release.name ?? `Cove ${newest}`) : `Cove ${newest}`).slice(0, 120),
          url: fresh
            ? String(release.html_url ?? 'https://github.com/btwfrost/cove/releases')
            : 'https://github.com/btwfrost/cove/releases',
          publishedAt: String(release.published_at ?? ''),
          notes: String(release.body ?? '').slice(0, 4000),
          installerUrl: installerUrl(newest),
        };
      }
    }
  } catch (error) {
    console.error('[updates] GitHub answered with an error:', error.message);
  }

  updatesCache = { at: Date.now(), body };
  res.json(body);
}

/** Kept for a future admin screen: cheap existence check without throwing. */
export async function databaseUp() {
  return (await withTimeout(all('SELECT 1'), DB_TIMEOUT_MS, null)) !== null;
}
