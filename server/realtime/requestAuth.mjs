// Socket credentials: session cookie, bearer token, or bot token in the query.

import { readToken, userByToken } from '../auth.mjs';
import { botFromRequest, botScopes, hashBotToken } from '../bots.mjs';
import { visitorAddressOf } from '../client-ip.mjs';

function queryToken(request) {
  try {
    return new URL(String(request.url ?? ''), 'http://cove.local').searchParams.get('token');
  } catch {
    return null;
  }
}

function cookieToken(request) {
  const raw = request.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === 'cove_session') {
      try {
        const token = decodeURIComponent(part.slice(idx + 1).trim());
        return /^[A-Za-z0-9._~-]{1,200}$/.test(token) ? token : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function clientIp(request) {
  // Same rule as the HTTP side: a forwarded address counts only when the
  // request really came through Cloudflare.
  return visitorAddressOf(request);
}

/**
 * Find the person or bot behind a socket handshake. A bot has no cookie, so
 * it may send its token in the Authorization header or in the query string,
 * because a browser WebSocket cannot set headers. A write-only bot may send
 * messages but may not listen to them.
 */
export async function authenticateSocket(request) {
  const token = cookieToken(request) ?? readToken(request);
  let user = await userByToken(token).catch(() => null);
  let isBot = false;
  let botTokenHash = null;
  if (!user) {
    const fromQuery = queryToken(request);
    let botRequest = request;
    let presented = null;
    if (fromQuery) {
      presented = fromQuery;
      botRequest = { headers: { authorization: `Bearer ${fromQuery}` } };
    } else {
      const match = /^Bearer\s+(\S+)$/.exec(String(request.headers?.authorization ?? ''));
      presented = match?.[1] ?? null;
    }
    const bot = await botFromRequest(botRequest).catch(() => null);
    if (bot) {
      user = bot;
      isBot = true;
      botTokenHash = presented ? hashBotToken(presented) : null;
    }
  }
  if (!user) return { ok: false, code: 4401, reason: 'signed out' };
  if (isBot && !botScopes(user).includes('read')) {
    return { ok: false, code: 4403, reason: 'read scope required' };
  }
  return { ok: true, user, isBot, token, botTokenHash };
}
