// Notices that arrive when the tab is closed.
//
// The browser hands us a subscription; we keep it and later send a small
// message through the push service. VAPID keys come from the environment, so
// a host without keys simply answers "not enabled" and nothing breaks.
import crypto from 'node:crypto';
import * as webpushModule from 'web-push';
import { all, one, run } from './db.mjs';
import { requireAuth } from './auth.mjs';
import { take } from './rate.mjs';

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
const SUBSCRIBE_WINDOW_MS = 60 * 60_000;

// A subscription is a URL the server later calls. Only the push services that
// real browsers use may be stored, or an account could make Cove probe its own
// network (SSRF). The suffix check also stops `evil-example.com` tricks.
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
  'web.push.apple.com',
];

function pushEndpoint(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    if (!PUSH_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return null;
    return url.href;
  } catch {
    return null;
  }
}

function allowed(ip) {
  return take(`push:${ip}`, SUBSCRIBE_MAX_PER_HOUR, SUBSCRIBE_WINDOW_MS);
}

// push_subscriptions is part of the schema in db.mjs, which runs at boot.

function text(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

/** Sends one notice to every device of one person. Never throws. */
export async function notifyUser(userId, payload) {
  if (!ENABLED || !userId) return 0;
  let rows = [];
  try {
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
      const endpoint = pushEndpoint(row.endpoint);
      if (!endpoint) {
        await run('DELETE FROM push_subscriptions WHERE endpoint = $1', [row.endpoint]).catch(
          () => undefined,
        );
        return;
      }
      const subscription = {
        endpoint,
        keys: { p256dh: row.p256dh, auth: row.auth },
      };
      try {
        // A dead push host must not hold the request for a minute.
        await webpush.sendNotification(subscription, body, { TTL: 300, timeout: 5000 });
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

    const endpoint = pushEndpoint(text(req.body?.endpoint, 500));
    const p256dh = text(req.body?.keys?.p256dh, 200);
    const auth = text(req.body?.keys?.auth, 100);
    if (!endpoint || !p256dh || !auth) {
      res.status(400).json({ error: 'That subscription is not valid.' });
      return;
    }

    try {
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
           SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
         WHERE push_subscriptions.user_id = EXCLUDED.user_id`,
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
