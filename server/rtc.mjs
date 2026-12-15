/**
 * ICE server list for the browser.
 *
 * Order of preference:
 *   1. Cloudflare Realtime TURN credentials (short lived, minted per request)
 *   2. Static TURN from your own coturn (TURN_URLS / TURN_USERNAME / TURN_PASSWORD)
 *   3. Public STUN only (peer to peer, no relay)
 */

const DEFAULT_STUN = 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';
const CF_DEFAULT_BASE = 'https://rtc.live.cloudflare.com';

function list(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function stunServers(env) {
  const urls = list(env.STUN_URLS || DEFAULT_STUN);
  return urls.length ? { urls } : null;
}

function staticTurn(env) {
  const urls = list(env.TURN_URLS);
  const username = String(env.TURN_USERNAME ?? '');
  const credential = String(env.TURN_PASSWORD ?? '');
  if (!urls.length || !username || !credential) return null;
  return { urls, username, credential };
}

/**
 * Ask Cloudflare for a short-lived TURN credential.
 * Docs: POST /v1/turn/keys/{id}/credentials/generate-ice-servers
 */
export async function cloudflareTurn(env = process.env, fetchImpl = fetch) {
  const keyId = String(env.CF_TURN_KEY_ID ?? '').trim();
  const token = String(env.CF_TURN_KEY_API_TOKEN ?? '').trim();
  if (!keyId || !token) return null;

  const ttl = Number(env.CF_TURN_TTL) || 86_400;
  const base = String(env.CF_TURN_API_BASE || CF_DEFAULT_BASE).replace(/\/$/, '');
  const url = `${base}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ttl }),
    signal: AbortSignal.timeout(6000),
  });

  if (!response.ok) {
    throw new Error(`Cloudflare TURN answered ${response.status}`);
  }

  const data = await response.json();
  const servers = Array.isArray(data?.iceServers) ? data.iceServers : [];
  const turn = servers.find((server) => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return urls.some((item) => typeof item === 'string' && item.startsWith('turn'));
  });

  if (!turn || !turn.username || !turn.credential) return null;
  return {
    urls: Array.isArray(turn.urls) ? turn.urls : [turn.urls],
    username: String(turn.username),
    credential: String(turn.credential),
  };
}

export async function buildIceServers({ env = process.env, fetchImpl = fetch, onError } = {}) {
  const servers = [];
  const stun = stunServers(env);
  if (stun) servers.push(stun);

  try {
    const turn = await cloudflareTurn(env, fetchImpl);
    if (turn) {
      servers.push(turn);
      return { iceServers: servers, provider: 'cloudflare' };
    }
  } catch (error) {
    if (onError) onError(error);
    else console.error('[rtc] Cloudflare TURN failed:', error instanceof Error ? error.message : error);
  }

  const turn = staticTurn(env);
  if (turn) {
    servers.push(turn);
    return { iceServers: servers, provider: 'turn' };
  }

  return { iceServers: servers, provider: 'stun' };
}

/** Cache so one page load does not hit the Cloudflare API per browser tab. */
const cache = { at: 0, payload: null, key: '' };
let inFlight = null;
let inFlightKey = '';

export async function cachedIceServers(env = process.env, fetchImpl = fetch) {
  const key = `${env.CF_TURN_KEY_ID ?? ''}|${env.TURN_URLS ?? ''}|${env.STUN_URLS ?? ''}`;
  const ttlSeconds = Math.min(Number(env.CF_TURN_TTL) || 86_400, 3600);
  const now = Date.now();
  if (cache.payload && cache.key === key && now - cache.at < (ttlSeconds - 60) * 1000) {
    return cache.payload;
  }
  // A cold cache with a burst of page loads makes one TURN request, not one
  // per visitor. The finished answer fills the cache for everyone.
  if (inFlight && inFlightKey === key) return inFlight;
  inFlightKey = key;
  inFlight = (async () => {
    try {
      const payload = await buildIceServers({ env, fetchImpl });
      cache.payload = payload;
      cache.at = Date.now();
      cache.key = key;
      return payload;
    } finally {
      if (inFlightKey === key) {
        inFlight = null;
        inFlightKey = '';
      }
    }
  })();
  return inFlight;
}

export function resetIceCache() {
  cache.at = 0;
  cache.payload = null;
  cache.key = '';
  inFlight = null;
  inFlightKey = '';
}
