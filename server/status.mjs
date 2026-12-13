import fs from 'node:fs';
import path from 'node:path';
import { one } from './db.mjs';
import { voiceRooms } from './rooms.mjs';
import { connectionCount } from './realtime.mjs';
import { ownRegion, regionList, regionName } from './regions.mjs';
import { peerHealth } from './bus.mjs';
import { mailHealth, mailHealthFallback } from './mail.mjs';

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
let cachedStatus = null;
let cachedAt = 0;
let lastCounts = null;
const STATUS_CACHE_MS = 5000;

/**
 * Fill the public counts once at boot. A boot already touches the database,
 * and a snapshot makes the status page useful without a minute-by-minute
 * query that would keep a free Neon compute awake.
 */
export async function warmStatusCounts() {
  try {
    lastCounts = await counts();
  } catch {
    // The status page can still show uptime and say counts are not checked.
  }
}

export async function statusHandler(req, res) {
  if (process.env.COVE_STATUS_LOG === '1') {
    const userAgent = String(req.get('user-agent') ?? '').slice(0, 160);
    const referer = String(req.get('referer') ?? '').slice(0, 200);
    console.log(`[status] ua="${userAgent}" ref="${referer}"`);
  }
  // The public page polls this route every minute. Do not touch the database
  // unless a monitor asks for it with ?db=1. The daily uptime job does that
  // once; a minute-by-minute count would keep a free Neon compute awake.
  const checkDatabase = String(req.query?.db ?? '') === '1';
  if (
    cachedStatus &&
    Date.now() - cachedAt < STATUS_CACHE_MS &&
    (!checkDatabase || cachedStatus.database !== 'not checked')
  ) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(cachedStatus);
    return;
  }
  // Ask the other machines before saying anything about their place. A region
  // with no answer stays unknown instead of painted green.
  const [data, peers, email] = await Promise.all([
    checkDatabase ? withTimeout(counts(), DB_TIMEOUT_MS, null) : Promise.resolve(null),
    withTimeout(peerHealth(), 1_800, []),
    withTimeout(mailHealth({ skipShared: !checkDatabase }), 3000, null),
  ]);
  if (data) lastCounts = data;
  const database = checkDatabase ? (data ? 'up' : 'down') : 'not checked';
  const servers = regionList().map((region) => {
    if (region.here) {
      return { ...region, state: database === 'down' ? 'down' : 'up', rttMs: 0 };
    }
    const peer = peers.find((one) => one.ok && one.region === region.code);
    return {
      ...region,
      state: peer ? 'up' : 'unknown',
      rttMs: peer ? peer.ms : null,
    };
  });
  const checkedServers = servers.filter((one) => one.state !== 'unknown').length;
  const mail = email ?? mailHealthFallback();
  // Email is part of the public health answer. "off" is a valid self-hosted
  // choice; every other state except "ok" needs attention.
  const emailBroken = mail.state !== 'ok' && mail.state !== 'off';

  res.setHeader('Cache-Control', 'no-store');
  const body = {
    ok: database !== 'down' && !emailBroken,
    version,
    // Which machine answered, and every place this deployment covers.
    region: ownRegion(),
    regionName: regionName(ownRegion()),
    servers,
    checkedServers,
    totalServers: servers.length,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    database,
    data: data ?? lastCounts,
    socket: { connections: connectionCount() },
    voiceRooms: voiceRooms.size,
    email: {
      state: mail.state,
      lastSend: mail.lastSend,
      checkedAt: mail.checkedAt,
    },
    checkedAt: Date.now(),
  };
  cachedStatus = body;
  cachedAt = Date.now();
  res.status(200).json(body);
}
