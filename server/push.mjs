// Notices that arrive when the tab is closed.
//
// The browser hands us a subscription; we keep it and later send a small
// message through the push service. VAPID keys come from the environment, so
// a host without keys simply answers "not enabled" and nothing breaks.
import crypto from 'node:crypto';
import * as webpushModule from 'web-push';
import { all, one, run } from './db.mjs';
import { requireAuth } from './auth.mjs';

// web-push is CommonJS, so the default may sit on `.default` or on the namespace.
const webpush = webpushModule.default ?? webpushModule;

const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:hello@covevoice.com';
const ENABLED = Boolean(PUBLIC_KEY && PRIVATE_KEY);

if (ENABLED) {
  webpush.setVapidDetails(SUBJECT, PUBLIC_KEY, PRIVATE_KEY);
}

const MAX_PER_ACCOUNT = 10;
const SUBSCRIBE_MAX_PER_HOUR = 20;

/** @type {Map<string, { count: number, startedAt: number }>} */
const attempts = new Map();

function allowed(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || now - entry.startedAt > 60 * 60_000) {
    attempts.set(ip, { count: 1, startedAt: now });
    return true;
  }
  entry.count += 1;
  return entry.count <= SUBSCRIBE_MAX_PER_HOUR;
}

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = run(
      `CREATE TABLE IF NOT EXISTS push_subscriptions (
         id TEXT PRIMARY KEY,
         user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         endpoint TEXT NOT NULL UNIQUE,
         p256dh TEXT NOT NULL,
         auth TEXT NOT NULL,
         created_at BIGINT NOT NULL
       )`,
    ).catch((error) => {
      tableReady = null;
      throw error;
    });
  }
  return tableReady;
}

function text(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

/** Sends one notice to every device of one person. Never throws. */
export async function notifyUser(userId, payload) {
  if (!ENABLED || !userId) return 0;
  let rows = [];
  try {
    await ensureTable();
    rows = await all('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [
      userId,
    ]);
  } catch {
    return 0;
  }
  if (rows.length === 0) return 0;

  const body = JSON.stringify({
    title: text(payload.title, 80) || 'Cove',
    body: text(payload.body, 160),
    url: text(payload.url, 300) || '/',
    tag: text(payload.tag, 60) || 'cove',
  });

  let sent = 0;
  await Promise.all(
    rows.map(async (row) => {
      const subscription = {
        endpoint: row.endpoint,
        keys: { p256dh: row.p256dh, auth: row.auth },
      };
      try {
        await webpush.sendNotification(subscription, body, { TTL: 300 });
        sent += 1;
      } catch (error) {
        const status = error?.statusCode;
        if (status === 404 || status === 410) {
          // The browser threw the subscription away, so should we.
          await run('DELETE FROM push_subscriptions WHERE endpoint = $1', [row.endpoint]).catch(
            () => undefined,
          );
        }
      }
    }),
  );
  return sent;
}

export function pushEnabled() {
  return ENABLED;
}

export function createPush(express) {
  const router = express.Router();

  // The browser needs the public half of the key to subscribe.
  router.get('/push/key', (_req, res) => {
    res.json({ enabled: ENABLED, publicKey: ENABLED ? PUBLIC_KEY : null });
  });

  router.post('/push/subscribe', requireAuth, async (req, res) => {
    if (!ENABLED) {
      res.status(503).json({ error: 'Notices are off on this server.' });
      return;
    }
    const ip = req.clientIp || req.ip || 'unknown';
    if (!allowed(ip)) {
      res.status(429).json({ error: 'Too many tries. Wait an hour.' });
      return;
    }

    const endpoint = text(req.body?.endpoint, 500);
    const p256dh = text(req.body?.keys?.p256dh, 200);
    const auth = text(req.body?.keys?.auth, 100);
    if (!endpoint.startsWith('https://') || !p256dh || !auth) {
      res.status(400).json({ error: 'That subscription is not valid.' });
      return;
    }

    try {
      await ensureTable();
      const mine = await one(
        'SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id = $1 AND endpoint <> $2',
        [req.user.id, endpoint],
      );
      if ((mine?.n ?? 0) >= MAX_PER_ACCOUNT) {
        res.status(400).json({ error: 'Ten devices is the limit. Remove one first.' });
        return;
      }
      await run(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (endpoint) DO UPDATE
           SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
        [crypto.randomUUID(), req.user.id, endpoint, p256dh, auth, Date.now()],
      );
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Could not save that device.' });
    }
  });

  router.post('/push/unsubscribe', requireAuth, async (req, res) => {
    const endpoint = text(req.body?.endpoint, 500);
    if (!endpoint) {
      res.status(400).json({ error: 'Which device?' });
      return;
    }
    try {
      await ensureTable();
      await run('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [
        req.user.id,
        endpoint,
      ]);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Could not remove that device.' });
    }
  });

  return router;
}
