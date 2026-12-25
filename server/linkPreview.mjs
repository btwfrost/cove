// Safe link previews.
//
// Preview fetches run on the server, so every URL and every redirect target is
// checked before a connection opens: only http/https, no credentials in the
// address, no local or private network hosts, and no DNS answer that lands in
// a private range. Bodies are capped, requests time out, and only images that
// belong to a cached preview can pass through the image proxy. That proxy
// keeps the viewer's address away from the third-party image host.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { one, run } from './db.mjs';

const MAX_URL = 2048;
const MAX_HTML = 256 * 1024;
const MAX_IMAGE = 2 * 1024 * 1024;
const TIMEOUT_MS = 4500;
const MAX_REDIRECTS = 3;
const PREVIEW_TTL = 24 * 60 * 60_000;
const FAIL_TTL = 10 * 60_000;
const IMAGE_TYPES = /^image\/(?:png|jpeg|jpg|gif|webp|avif)(?:\s*;|$)/i;
const HTML_TYPES = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i;
const inflight = new Map();

/** True for an address that must never be reached by a server-side fetch. */
export function isPrivateAddress(value) {
  const raw = String(value ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(raw)) {
    const [a, b, c] = raw.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 || a === 255) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    return false;
  }
  if (net.isIPv6(raw)) {
    const groups = parseIPv6Groups(raw);
    if (!groups) return true;
    // IPv4-mapped (::ffff:0:0/96) and the rest of ::/96.
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      const mapped = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
      return isPrivateAddress(mapped);
    }
    if (groups.slice(0, 6).every((group) => group === 0)) return true;
    const first = groups[0];
    if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true; // link/site local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (first === 0x2002) return true; // 6to4
    if (first === 0x2001 && (groups[1] === 0 || groups[1] === 0x0db8)) return true; // Teredo/documentation
    if (first === 0x0064 && groups[1] === 0xff9b) return true; // NAT64
    return false;
  }
  return false;
}

function parseIPv6Groups(raw) {
  let text = raw;
  if (text.includes('.')) {
    const colon = text.lastIndexOf(':');
    if (colon < 0) return null;
    const tail = text.slice(colon + 1);
    if (!net.isIPv4(tail)) return null;
    const bytes = tail.split('.').map(Number);
    text = `${text.slice(0, colon)}:${((bytes[0] << 8) | bytes[1]).toString(16)}:${((bytes[2] << 8) | bytes[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

/** Validates and normalizes an address before any network work happens. */
export function validatePreviewUrl(input) {
  if (typeof input !== 'string') return { ok: false, error: 'Pick a link.' };
  const raw = input.trim();
  if (raw.length < 8 || raw.length > MAX_URL) {
    return { ok: false, error: 'That link is too long or too short.' };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) {
    return { ok: false, error: 'That link is not valid.' };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'That link is not valid.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'Only web links can be previewed.' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Links with a sign-in cannot be previewed.' };
  }
  if (url.port && !((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443'))) {
    return { ok: false, error: 'Only standard web ports are allowed.' };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.length > 253) return { ok: false, error: 'That link is not valid.' };
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.lan')
  ) {
    return { ok: false, error: 'That link points to a private address.' };
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) return { ok: false, error: 'That link points to a private address.' };
  } else if (!host.includes('.')) {
    return { ok: false, error: 'Use a public web address.' };
  }
  url.hash = '';
  if (url.toString().length > MAX_URL) return { ok: false, error: 'That link is too long.' };
  return { ok: true, url: url.toString() };
}

/** Resolves a host and refuses when any answer is private. */
async function publicLookup(hostname) {
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new Error('private address');
    return { address: hostname, family: net.isIP(hostname) };
  }
  const records = await Promise.race([
    dns.lookup(hostname, { all: true, verbatim: true }),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('lookup timeout')), 2500);
      timer.unref?.();
    }),
  ]);
  if (!Array.isArray(records) || records.length === 0) throw new Error('no address');
  for (const record of records) {
    if (!record?.address || isPrivateAddress(record.address)) throw new Error('private address');
  }
  return records[0];
}

function requestOnce(urlString, { lookup, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const client = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const request = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        agent: false,
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Encoding': 'identity',
          'User-Agent': 'CoveLinkPreview/1.0',
        },
        lookup: (_host, _options, callback) => callback(null, lookup.address, lookup.family),
      },
      (response) => {
        const status = Number(response.statusCode) || 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.location;
          response.resume();
          if (!location) {
            reject(new Error('redirect without location'));
            return;
          }
          finish(resolve, { redirect: location });
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          reject(new Error(`status ${status}`));
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            request.destroy();
            finish(reject, new Error('body too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          finish(resolve, {
            buffer: Buffer.concat(chunks),
            contentType: String(response.headers['content-type'] ?? ''),
          });
        });
        response.on('error', (error) => finish(reject, error));
      },
    );
    const timer = setTimeout(() => {
      request.destroy();
      finish(reject, new Error('timeout'));
    }, timeoutMs);
    timer.unref?.();
    request.on('error', (error) => finish(reject, error));
    request.end();
  });
}

/** Fetches one validated URL, re-checking DNS and address on every redirect. */
export async function fetchSafe(input, { maxBytes, timeoutMs = TIMEOUT_MS, redirects = MAX_REDIRECTS, contentType = null } = {}) {
  let current = validatePreviewUrl(input);
  if (!current.ok) throw new Error(current.error);
  let url = current.url;
  for (let hop = 0; hop <= redirects; hop += 1) {
    const checked = validatePreviewUrl(url);
    if (!checked.ok) throw new Error(checked.error);
    url = checked.url;
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    const lookup = await publicLookup(host);
    const response = await requestOnce(url, { lookup, maxBytes, timeoutMs });
    if (response.redirect) {
      if (hop === redirects) throw new Error('too many redirects');
      const next = new URL(response.redirect, url);
      const nextChecked = validatePreviewUrl(next.toString());
      if (!nextChecked.ok) throw new Error(nextChecked.error);
      url = nextChecked.url;
      continue;
    }
    if (contentType && !contentType.test(response.contentType)) {
      throw new Error('unexpected content type');
    }
    return { ...response, finalUrl: url };
  }
  throw new Error('too many redirects');
}

function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, entity) => {
    const lower = entity.toLowerCase();
    const named = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
      ndash: '–',
      mdash: '—',
      hellip: '…',
    };
    if (named[lower] !== undefined) return named[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : all;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : all;
    }
    return all;
  });
}

function metaText(value, max) {
  return decodeEntities(String(value ?? ''))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Pulls title, description, site name and one safe image URL from HTML. */
export function parseMetadata(html, baseUrl) {
  const source = String(html ?? '').slice(0, MAX_HTML);
  const metas = new Map();
  for (const match of source.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = {};
    for (const attr of match[0].matchAll(
      /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g,
    )) {
      attrs[attr[1].toLowerCase()] = attr[2] ?? attr[3] ?? attr[4] ?? '';
    }
    const key = String(attrs.property || attrs.name || '').toLowerCase();
    if (key && attrs.content && !metas.has(key)) metas.set(key, attrs.content);
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] ?? '';
  const pick = (...keys) => {
    for (const key of keys) {
      const value = metas.get(key);
      if (value && String(value).trim()) return value;
    }
    return '';
  };
  const title = metaText(pick('og:title', 'twitter:title') || titleTag, 160);
  const description = metaText(
    pick('og:description', 'twitter:description', 'description'),
    300,
  );
  let hostname = '';
  try {
    hostname = new URL(baseUrl).hostname.replace(/^www\./i, '');
  } catch {
    hostname = '';
  }
  const siteName = metaText(pick('og:site_name', 'application-name') || hostname, 80);
  let imageUrl = null;
  const rawImage = pick('og:image', 'og:image:url', 'twitter:image', 'twitter:image:src');
  if (rawImage) {
    try {
      const resolved = new URL(decodeEntities(String(rawImage)), baseUrl).toString();
      const checked = validatePreviewUrl(resolved);
      if (checked.ok) imageUrl = checked.url;
    } catch {
      imageUrl = null;
    }
  }
  if (!title && !description) return null;
  return {
    title: title || null,
    description: description || null,
    siteName: siteName || null,
    imageUrl,
  };
}

function previewFromRow(row) {
  if (!row || !row.ok) return null;
  return {
    title: row.title ?? null,
    description: row.description ?? null,
    siteName: row.site_name ?? null,
    imageUrl: row.image_url ?? null,
  };
}

async function fetchMetadata(url) {
  const fetched = await fetchSafe(url, {
    maxBytes: MAX_HTML,
    timeoutMs: TIMEOUT_MS,
    redirects: MAX_REDIRECTS,
    contentType: HTML_TYPES,
  });
  return parseMetadata(fetched.buffer.toString('utf8'), fetched.finalUrl);
}

/** Returns the cached or freshly fetched preview for one link. */
export async function previewForUrl(input) {
  const checked = validatePreviewUrl(input);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error };
  const url = checked.url;
  const hash = crypto.createHash('sha256').update(url).digest('hex');
  const existing = await one('SELECT * FROM link_previews WHERE url_hash = $1', [hash]);
  if (existing) {
    const age = Date.now() - Number(existing.fetched_at ?? 0);
    if (age < (existing.ok ? PREVIEW_TTL : FAIL_TTL)) {
      return { ok: true, preview: previewFromRow(existing) };
    }
  }
  const running = inflight.get(hash);
  if (running) return { ok: true, preview: await running };

  const task = (async () => {
    let meta = null;
    try {
      meta = await fetchMetadata(url);
    } catch {
      meta = null;
    }
    try {
      await run(
        `INSERT INTO link_previews (url_hash, title, description, site_name, image_url, ok, fetched_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (url_hash) DO UPDATE SET
           title = EXCLUDED.title, description = EXCLUDED.description,
           site_name = EXCLUDED.site_name, image_url = EXCLUDED.image_url,
           ok = EXCLUDED.ok, fetched_at = EXCLUDED.fetched_at`,
        [
          hash,
          meta?.title ?? null,
          meta?.description ?? null,
          meta?.siteName ?? null,
          meta?.imageUrl ?? null,
          Boolean(meta),
          Date.now(),
        ],
      );
    } catch {
      /* a missing cache row does not stop this answer */
    }
    return meta;
  })();
  inflight.set(hash, task);
  try {
    return { ok: true, preview: await task };
  } finally {
    inflight.delete(hash);
  }
}

/** The image proxy only serves pictures that a fresh preview points at. */
export async function fetchPreviewImage(input) {
  const checked = validatePreviewUrl(input);
  if (!checked.ok) return { ok: false, status: 404, error: 'Picture not available.' };
  const url = checked.url;
  const row = await one(
    `SELECT 1 AS ok FROM link_previews
      WHERE image_url = $1 AND ok = TRUE AND fetched_at > $2 LIMIT 1`,
    [url, Date.now() - PREVIEW_TTL],
  );
  if (!row) return { ok: false, status: 404, error: 'Picture not available.' };
  try {
    const fetched = await fetchSafe(url, {
      maxBytes: MAX_IMAGE,
      timeoutMs: 5000,
      redirects: 2,
      contentType: IMAGE_TYPES,
    });
    const contentType = String(fetched.contentType).split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPES.test(contentType) || fetched.buffer.length === 0) {
      return { ok: false, status: 404, error: 'Picture not available.' };
    }
    return { ok: true, buffer: fetched.buffer, contentType };
  } catch {
    return { ok: false, status: 404, error: 'Picture not available.' };
  }
}
