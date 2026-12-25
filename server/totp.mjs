/**
 * Two-factor codes with no dependency: RFC 6238 TOTP over RFC 4226 HOTP.
 *
 * SHA1, 6 digits, 30 second steps, and a one step window on each side so a
 * slightly early or late code still works. Recovery codes are single use and
 * stored as SHA-256 hashes, never in clear.
 */
import crypto from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;
const DIGITS = 6;

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text ?? '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

/** The code for one time step. */
export function totpAt(secret, counter) {
  const key = base32Decode(secret);
  const message = Buffer.alloc(8);
  const high = Math.floor(counter / 2 ** 32);
  const low = counter % 2 ** 32;
  message.writeUInt32BE(high, 0);
  message.writeUInt32BE(low, 4);
  const digest = crypto.createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

export function codeFor(secret, at = Date.now()) {
  return totpAt(secret, Math.floor(at / 1000 / STEP_SECONDS));
}

export function verifyTotpStep(secret, code, at = Date.now()) {
  if (!secret) return null;
  const shown = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(shown)) return null;
  const step = Math.floor(at / 1000 / STEP_SECONDS);
  for (let offset = -1; offset <= 1; offset += 1) {
    const counter = Math.max(0, step + offset);
    const expected = Buffer.from(totpAt(secret, counter));
    const given = Buffer.from(shown);
    if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) return counter;
  }
  return null;
}

export function verifyTotp(secret, code, at = Date.now()) {
  return verifyTotpStep(secret, code, at) !== null;
}

export function otpauthUrl({ secret, account, issuer = 'Cove' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function recoveryCodes(count = 8) {
  const codes = [];
  const letters = RECOVERY_ALPHABET.length;
  for (let i = 0; i < count; i += 1) {
    let code = '';
    for (let j = 0; j < 10; j += 1) code += RECOVERY_ALPHABET[crypto.randomInt(letters)];
    codes.push(`${code.slice(0, 5)}-${code.slice(5)}`);
  }
  return codes;
}

export function hashRecovery(code) {
  return crypto
    .createHash('sha256')
    .update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .digest('hex');
}

/** True when the code was one of the stored hashes; the used one is removed. */
export function takeRecovery(storedJson, code) {
  let list = [];
  try {
    list = JSON.parse(String(storedJson ?? '[]'));
  } catch {
    return { ok: false, rest: String(storedJson ?? '[]') };
  }
  if (!Array.isArray(list) || list.length === 0) return { ok: false, rest: JSON.stringify(list) };
  const hash = hashRecovery(code);
  const index = list.indexOf(hash);
  if (index === -1) return { ok: false, rest: JSON.stringify(list) };
  list.splice(index, 1);
  return { ok: true, rest: JSON.stringify(list) };
}
