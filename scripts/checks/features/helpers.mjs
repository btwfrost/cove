// Shared helpers for the end-to-end feature checks: HTTP calls, login,
// uploads, the mock Discord API and the live socket wrapper.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import pg from 'pg';
import { WebSocket } from 'ws';

const BASE_URL = String(process.env.DATABASE_URL ?? '').trim();
const LOCAL = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(BASE_URL);
const ALLOWED = Boolean(BASE_URL) && (LOCAL || process.env.COVE_FEATURE_TEST === '1');
const SKIP = !BASE_URL
  ? 'Set DATABASE_URL to a disposable Postgres.'
  : 'DATABASE_URL is not local. Set COVE_FEATURE_TEST=1 to allow this test.';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function adminClient(url) {
  const ssl = /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(url)
    ? { rejectUnauthorized: true }
    : undefined;
  return new pg.Client({ connectionString: url, ssl });
}

async function apiFetch(base, pathname, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  const fresh = (response.headers.getSetCookie?.() ?? []).map((value) => value.split(';')[0]);
  return { status: response.status, data, cookie: fresh.join('; ') || cookie };
}

async function upload(base, cookie, { name, mime, bytes }) {
  const query = new URLSearchParams({ kind: 'file', name });
  const response = await fetch(`${base}/api/media?${query}`, {
    method: 'POST',
    headers: { 'content-type': mime, ...(cookie ? { cookie } : {}) },
    body: bytes,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  assert.equal(response.status, 201, `upload: ${JSON.stringify(data)}`);
  return data.media.id;
}

async function login(base, username, password) {
  const result = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(result.status, 200, `login ${username}: ${JSON.stringify(result.data)}`);
  assert.ok(result.cookie, 'login sets a session cookie');
  return result.cookie;
}

/* A stand-in for Discord: the real import code reads these routes and the
 * pictures from one local server, so the emoji path is tested end to end
 * without a bot token or the internet. */
const DISCORD_GOOD_TOKEN = 'mock-bot-token-abcdefghijklmnop';
const DISCORD_BAD_TOKEN = 'bad-bot-token-abcdefghijklmnop';
const MOCK_GUILD_ID = '123456789012345678';
const MOCK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const MOCK_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

function startDiscordMock() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // The API needs the bot header; the CDN pictures are public, as at Discord.
    if (
      url.pathname.startsWith('/guilds/') &&
      req.headers.authorization !== `Bot ${DISCORD_GOOD_TOKEN}`
    ) {
      return json(401, { message: '401: Unauthorized', code: 0 });
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}`) {
      return json(200, { id: MOCK_GUILD_ID, name: 'Mock Discord', icon: null });
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}/channels`) {
      return json(200, [{ id: '333333333333333333', type: 0, name: 'general', position: 0 }]);
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}/roles`) {
      return json(200, [{ id: MOCK_GUILD_ID, name: '@everyone', color: 0, position: 0 }]);
    }
    if (url.pathname === `/guilds/${MOCK_GUILD_ID}/emojis`) {
      return json(200, [
        { id: '111111111111111111', name: 'party parrot', animated: false },
        { id: '222222222222222222', name: 'party wave', animated: true },
      ]);
    }
    const media = /^\/emojis\/(\d{17,20})\.(png|gif)$/.exec(url.pathname);
    if (media) {
      const bytes = media[2] === 'gif' ? MOCK_GIF : MOCK_PNG;
      res.writeHead(200, {
        'content-type': `image/${media[2]}`,
        'content-length': bytes.length,
      });
      res.end(bytes);
      return;
    }
    json(404, { message: '404: Not Found', code: 0 });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function createSocketFor(base) {
  return async function socketFor(cookie) {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, {
      headers: { cookie },
    });
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      queue.push(data);
      for (const waiter of [...waiters]) {
        if (waiter.match(data)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(data);
        }
      }
    });
    function next(match, ms = 4000) {
      const found = queue.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve };
        waiters.push(waiter);
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(new Error('socket message timed out'));
        }, ms);
        const done = waiter.resolve;
        waiter.resolve = (value) => {
          clearTimeout(timer);
          done(value);
        };
      });
    }
    const closed = new Promise((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    await next((data) => data.type === 'ready');
    return {
      ws,
      next,
      closed,
      /** Every frame received so far, for duplicate and ordering checks. */
      events: queue,
      clear() {
        queue.length = 0;
      },
    };
  };
}

/** Inserts a disposable person and an already signed-in session. */
async function createUserWithSession(db, passwordHash, label, now = Date.now()) {
  const id = crypto.randomUUID();
  const username = `${label}_${crypto.randomBytes(3).toString('hex')}`.toLowerCase();
  const displayName = `Check ${label}`;
  const token = crypto.randomBytes(32).toString('base64url');
  await db.run(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, $2, $3, $4, '#3ee0bb', '1000', 'online', $5)`,
    [id, username, displayName, passwordHash, now],
  );
  await db.run(
    `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
     VALUES ($1, $2, $3, 'feature check', $3)`,
    [token, id, now],
  );
  return { id, username, displayName, token, cookie: `cove_session=${token}` };
}

/** Opens a socket and reports whether it became ready or closed/refused. */
function probeSocket(base, cookie, ms = 3000) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, {
      headers: cookie ? { cookie } : {},
    });
    let ready = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws.readyState === 1) ws.close();
        else ws.terminate();
      } catch {
        /* already gone */
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ready, code: 0, timedOut: true }), ms);
    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(String(raw));
        if (data.type === 'ready') {
          ready = true;
          finish({ ready: true, code: 0, timedOut: false });
        }
      } catch {
        /* not JSON */
      }
    });
    ws.on('close', (code) => finish({ ready, code, timedOut: false }));
    ws.on('error', () => {
      /* the close event carries the result */
    });
  });
}

export {
  BASE_URL,
  ALLOWED,
  SKIP,
  sleep,
  freePort,
  adminClient,
  apiFetch,
  upload,
  login,
  DISCORD_GOOD_TOKEN,
  DISCORD_BAD_TOKEN,
  MOCK_GUILD_ID,
  startDiscordMock,
  createSocketFor,
  probeSocket,
  createUserWithSession,
};
