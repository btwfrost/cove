// Cloudflare R2 storage for pictures and clips.
//
// R2 speaks the S3 API, so this is a small AWS Signature V4 signer with PUT,
// GET and DELETE. No dependency is needed. The bucket stays private: nothing
// is ever linked to directly, and every read goes through the app's own
// permission checks first.
//
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
//
// When any one of them is missing, the app keeps the bytes in Postgres.
import crypto from 'node:crypto';

const REGION = 'auto';
const SERVICE = 's3';
const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex');

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** Signs one request and returns the headers to send. Exported for tests. */
export function signRequest({
  method,
  host,
  path,
  headers,
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region = REGION,
  service = SERVICE,
  date = new Date(),
}) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const all = { ...headers, host, 'x-amz-date': amzDate };
  const names = Object.keys(all)
    .map((name) => name.toLowerCase())
    .sort();
  const canonicalHeaders = names.map((name) => `${name}:${String(all[name]).trim()}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [
    method,
    path,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash ?? EMPTY_HASH,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service),
    'aws4_request',
  );
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** The four values, or null when R2 is not configured. */
export function r2Config() {
  const accountId = String(process.env.R2_ACCOUNT_ID ?? '').trim();
  const accessKeyId = String(process.env.R2_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = String(process.env.R2_SECRET_ACCESS_KEY ?? '').trim();
  const bucket = String(process.env.R2_BUCKET ?? '').trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  return { accountId, accessKeyId, secretAccessKey, bucket };
}

export function r2Enabled() {
  return r2Config() !== null;
}

function objectPath(config, key) {
  const parts = String(key).split('/');
  // A key comes from our own rows, but a `..` segment would let a bad row
  // address another path on the bucket host. Refuse it.
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('bad media key');
  }
  return `/${config.bucket}/${parts.map((part) => encodeURIComponent(part)).join('/')}`;
}

// The real endpoint is R2. A self-hosted S3 (MinIO) or a test stub can set
// R2_ENDPOINT instead.
function endpoint(config) {
  const custom = String(process.env.R2_ENDPOINT ?? '').trim().replace(/\/+$/, '');
  if (custom) return custom.replace(/^https?:\/\//, '');
  return `${config.accountId}.r2.cloudflarestorage.com`;
}

function scheme() {
  return String(process.env.R2_ENDPOINT ?? '').trim().startsWith('http://') ? 'http' : 'https';
}

/** Stores one object. Returns the key it is stored under. */
export async function putObject(key, body, { contentType, timeoutMs = 15000 } = {}) {
  const config = r2Config();
  if (!config) throw new Error('R2 is not configured.');

  const host = endpoint(config);
  const path = objectPath(config, key);
  const payloadHash = sha256Hex(body);
  const headers = {
    'content-type': contentType ?? 'application/octet-stream',
    'x-amz-content-sha256': payloadHash,
  };

  const signed = signRequest({
    method: 'PUT',
    host,
    path,
    headers,
    payloadHash,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });
  // The Host header belongs to fetch; sending it by hand upsets some runtimes.
  const outgoing = { ...signed };
  delete outgoing.host;

  const answer = await fetch(`${scheme()}://${host}${path}`, {
    method: 'PUT',
    headers: outgoing,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!answer.ok) {
    const detail = await answer.text().catch(() => '');
    throw new Error(`R2 said ${answer.status} ${detail.slice(0, 200)}`);
  }
  return key;
}

/**
 * Asks for one object. The caller has already checked who may read it.
 * Returns { ok: true, status, body, contentLength, contentRange, contentType }
 * where body is a web stream, or { ok: false, status }.
 */
export async function getObject(key, { range, timeoutMs = 20000 } = {}) {
  const config = r2Config();
  if (!config) return { ok: false, status: 503 };

  const host = endpoint(config);
  const path = objectPath(config, key);
  // A GET has no body to hash, and R2 rejects a request that hashes an empty
  // body here: it answers 400 "Missing x-amz-content-sha256". The value below
  // says "not hashed" and must match in the header and in the signature.
  const headers = { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' };
  if (range) headers.range = range;

  const signed = signRequest({
    method: 'GET',
    host,
    path,
    headers,
    payloadHash: 'UNSIGNED-PAYLOAD',
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });
  const outgoing = { ...signed };
  delete outgoing.host;

  try {
    const answer = await fetch(`${scheme()}://${host}${path}`, {
      method: 'GET',
      headers: outgoing,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!answer.ok) {
      // Drain the body so the socket can be reused, never throw on it.
      await answer.text().catch(() => '');
      return { ok: false, status: answer.status };
    }
    return {
      ok: true,
      status: answer.status,
      body: answer.body,
      contentLength: answer.headers.get('content-length'),
      contentRange: answer.headers.get('content-range'),
      contentType: answer.headers.get('content-type'),
    };
  } catch {
    return { ok: false, status: 502 };
  }
}

/** Reads one whole object for backup. Throws when the bucket refuses. */
export async function getObjectBytes(key, { timeoutMs = 120000 } = {}) {
  const answer = await getObject(key, { timeoutMs });
  if (!answer.ok) {
    const error = new Error(`R2 GET ${key} failed with ${answer.status}`);
    error.status = answer.status;
    throw error;
  }
  const chunks = [];
  for await (const chunk of answer.body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Removes one object. A missing object counts as success. */
export async function deleteObject(key) {
  const config = r2Config();
  if (!config) return false;

  const host = endpoint(config);
  const path = objectPath(config, key);
  // R2 requires x-amz-content-sha256 on DELETE too; without it the request
  // returns 400 Missing x-amz-content-sha256.
  const headers = { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' };
  const signed = signRequest({
    method: 'DELETE',
    host,
    path,
    headers,
    payloadHash: 'UNSIGNED-PAYLOAD',
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });
  const outgoing = { ...signed };
  delete outgoing.host;

  try {
    const answer = await fetch(`${scheme()}://${host}${path}`, {
      method: 'DELETE',
      headers: outgoing,
      signal: AbortSignal.timeout(10000),
    });
    await answer.text().catch(() => '');
    return answer.ok || answer.status === 404;
  } catch {
    return false;
  }
}
