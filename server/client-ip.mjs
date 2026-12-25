// Work out who is really asking.
//
// The site sits behind Cloudflare, and Cloudflare sits behind Fly. Fly adds its
// own proxy hop and reports the address it saw in `Fly-Client-IP`, which a
// client cannot set through its proxy. Cloudflare reports the visitor in
// `CF-Connecting-IP` and in the first entry of `X-Forwarded-For`.
//
// A request that reaches the Fly address directly can fill those headers with
// anything, so headers are only trusted when the proxy address Fly saw is one
// of Cloudflare's own. Otherwise the proxy address is the visitor.

// Cloudflare's published ranges, https://www.cloudflare.com/ips-v4 and -v6.
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

function parse4(text) {
  const parts = String(text).split('.');
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

function parse(address) {
  if (!address) return null;
  let text = String(address).trim();
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0) return null;
    text = text.slice(1, end);
  }
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text) return null;
  if (!text.includes(':')) return parse4(text);
  if (text.includes('.')) {
    const colon = text.lastIndexOf(':');
    if (colon < 0) return null;
    const tail = parse4(text.slice(colon + 1));
    if (!tail) return null;
    const high = ((tail[0] << 8) | tail[1]).toString(16);
    const low = ((tail[2] << 8) | tail[3]).toString(16);
    text = `${text.slice(0, colon + 1)}${high}:${low}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/** Loopback, private and link-local peers can be trusted proxy hops. */
export function isTrustedProxyPeer(address) {
  const bytes = parse(address);
  if (!bytes) return false;
  if (bytes.length === 4) {
    const [a, b] = bytes;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isTrustedProxyPeer(bytes.slice(12).join('.'));
  }
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  return (bytes[0] & 0xfe) === 0xfc || (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80);
}

function inRange(address, range) {
  if (!address) return false;
  const [network, bitsText] = range.split('/');
  const bits = Number(bitsText);
  const a = parse(address);
  const b = parse(network);
  if (!a || !b || a.length !== b.length || a.some((byte) => Number.isNaN(byte))) return false;
  for (let i = 0; i < bits; i += 1) {
    const byte = i >> 3;
    const mask = 1 << (7 - (i % 8));
    if ((a[byte] & mask) !== (b[byte] & mask)) return false;
  }
  return true;
}

export function isCloudflare(address) {
  return CLOUDFLARE_RANGES.some((range) => inRange(address, range));
}

function header(headers, name) {
  const value = headers?.[name];
  if (Array.isArray(value)) return value[0] ?? '';
  return typeof value === 'string' ? value : '';
}

/** True on a Fly Machine, where the platform sets these variables. */
function isFlyRuntime(env = process.env) {
  return Boolean(
    String(env.FLY_ALLOC_ID ?? '').trim() ||
      String(env.FLY_MACHINE_ID ?? '').trim() ||
      String(env.FLY_APP_NAME ?? '').trim(),
  );
}

/**
 * The visitor address to count limits against.
 * @param {Record<string, any>} headers
 * @param {string | undefined} socketAddress
 * @param {Record<string, string | undefined>} env
 */
export function visitorAddress(headers, socketAddress, env = process.env) {
  const forwardedChain = header(headers, 'x-forwarded-for')
    .split(',')
    .map((one) => one.trim())
    .filter(Boolean);
  const trustForwarded = env.COVE_TRUST_FORWARDED === 'on';
  const flyHeader = header(headers, 'fly-client-ip').trim();
  const flyPeer = isFlyRuntime(env) && isTrustedProxyPeer(socketAddress) ? flyHeader : '';
  const peer = flyPeer || socketAddress || '';

  if (isCloudflare(peer)) {
    const cloudflare = header(headers, 'cf-connecting-ip').trim();
    return cloudflare || forwardedChain[0] || peer || 'unknown';
  }

  // A local run has no proxy in front, so the forwarded list is the only clue.
  // Only a developer asks for this; production never sets it.
  if (!flyPeer && trustForwarded && forwardedChain[0]) {
    return forwardedChain[0];
  }

  return peer || 'unknown';
}

/** Same answer for a WebSocket upgrade request. */
export function visitorAddressOf(request) {
  return visitorAddress(request.headers, request.socket?.remoteAddress);
}
