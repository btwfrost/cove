import fs from 'node:fs';
import path from 'node:path';
import { one } from './db.mjs';
import { voiceRooms } from './rooms.mjs';
import { connectionCount, slowDownCloseCount } from './realtime.mjs';
import { ownRegion, regionBlurb, regionList, regionName } from './regions.mjs';
import { busStats, peerHealth } from './bus.mjs';
import { mailHealth, mailHealthFallback } from './mail.mjs';
import { startVoiceMonitor, voiceHealth } from './voiceMonitor.mjs';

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
let countsAt = null;
const STATUS_CACHE_MS = 5000;

/**
 * Fill the public counts once at boot. A boot already touches the database,
 * and a snapshot makes the status page useful without a minute-by-minute
 * query that would keep a free Neon compute awake.
 */
export async function warmStatusCounts() {
  startVoiceMonitor();
  try {
    lastCounts = await counts();
    countsAt = Date.now();
  } catch {
    // The status page can still show uptime and say counts are not checked.
  }
}

/** The public health answer, shared by the status JSON route and the page. */
export async function statusSnapshot() {
  if (cachedStatus && Date.now() - cachedAt < STATUS_CACHE_MS) return cachedStatus;
  // This route never queries the database: the public page polls it every
  // minute, and a free Neon compute must be allowed to sleep. Counts come from
  // the boot snapshot; the database state is therefore "at last start".
  const [peers, email] = await Promise.all([
    withTimeout(peerHealth(), 1_800, []),
    withTimeout(mailHealth({ skipShared: true }), 3000, null),
  ]);
  const bus = busStats();
  // Count each machine once. A duplicate or stale entry that resolves to a live
  // machine must not look like a second healthy peer. Old machines during a
  // rolling deploy may omit machineId, so fall back to their list position.
  const answeredPeers = bus.on
    ? new Set(
        peers
          .map((peer, index) => (peer?.ok ? peer.machineId || `peer-${index}` : ''))
          .filter(Boolean),
      ).size
    : 0;
  const configuredPeers = bus.on ? bus.peers : 0;
  const peerNetwork = {
    enabled: bus.on,
    configured: configuredPeers,
    answered: Math.min(configuredPeers, answeredPeers),
    failed: Math.max(0, configuredPeers - answeredPeers),
  };
  const database = lastCounts ? 'up' : 'down';
  const servers = regionList().map((region) => {
    const blurb = regionBlurb(region.code);
    if (region.here) {
      return { ...region, blurb, state: database === 'down' ? 'down' : 'up', rttMs: 0 };
    }
    const peer = peers.find((one) => one.ok && one.region === region.code);
    return {
      ...region,
      blurb,
      state: peer ? 'up' : 'unknown',
      rttMs: peer ? peer.ms : null,
    };
  });
  const checkedServers = servers.filter((one) => one.state !== 'unknown').length;
  const mail = email ?? mailHealthFallback();
  // Email is part of the public health answer. "off" is a valid self-hosted
  // choice; every other state except "ok" needs attention.
  const emailBroken = mail.state !== 'ok' && mail.state !== 'off';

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
    data: lastCounts,
    countsAt,
    socket: { connections: connectionCount(), slowDownCloses: slowDownCloseCount() },
    voiceRooms: voiceRooms.size,
    // Totals only; never expose user ids, room ids or peer addresses.
    peerNetwork,
    voice: voiceHealth(),
    email: {
      state: mail.state,
      lastSend: mail.lastSend,
      checkedAt: mail.checkedAt,
    },
    checkedAt: Date.now(),
  };
  cachedStatus = body;
  cachedAt = Date.now();
  return body;
}

export async function statusHandler(req, res) {
  if (process.env.COVE_STATUS_LOG === '1') {
    const userAgent = String(req.get('user-agent') ?? '').slice(0, 160);
    const referer = String(req.get('referer') ?? '').slice(0, 200);
    console.log(`[status] ua="${userAgent}" ref="${referer}"`);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(await statusSnapshot());
}
