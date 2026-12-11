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

function parse(address) {
  if (!address) return null;
  const plain = String(address).trim().replace(/^\[/, '').replace(/\]$/, '');
  const bare = plain.includes(':') ? plain.split('%')[0] : plain;
  if (bare.includes(':')) {
    const groups = bare.split(':');
    if (groups.some((group) => group.length > 4)) return null;
    const bytes = [];
    for (let i = 0; i < 8; i += 1) {
      const value = groups[i] ? parseInt(groups[i], 16) : 0;
      if (Number.isNaN(value)) return null;
      bytes.push((value >> 8) & 0xff, value & 0xff);
    }
    return bytes;
  }
  const parts = bare.split('.');
  if (parts.length !== 4) return null;
  return parts.map((part) => {
    const value = Number(part);
    return Number.isInteger(value) && value >= 0 && value <= 255 ? value : NaN;
  });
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

/**
 * The visitor address to count limits against.
 * @param {Record<string, any>} headers
 * @param {string | undefined} socketAddress
 */
export function visitorAddress(headers, socketAddress) {
  const forwardedChain = header(headers, 'x-forwarded-for')
    .split(',')
    .map((one) => one.trim())
    .filter(Boolean);
  const flyPeer = header(headers, 'fly-client-ip');
  const peer = flyPeer || socketAddress || '';

  if (isCloudflare(peer)) {
    return header(headers, 'cf-connecting-ip') || forwardedChain[0] || peer || 'unknown';
  }

  // A local run has no proxy in front, so the forwarded list is the only clue.
  // Only a developer asks for this; production never sets it.
  if (!flyPeer && process.env.COVE_TRUST_FORWARDED === 'on' && forwardedChain[0]) {
    return forwardedChain[0];
  }

  return peer || 'unknown';
}

/** Same answer for a WebSocket upgrade request. */
export function visitorAddressOf(request) {
  return visitorAddress(request.headers, request.socket?.remoteAddress);
}
