// Cloudflare R2 storage for pictures and clips.
//
// R2 speaks the S3 API, so this is a small AWS Signature V4 signer and a PUT.
// No dependency is needed. Five variables turn it on:
//
//   R2_ACCOUNT_ID  the Cloudflare account id
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY  the R2 API token pair
//   R2_BUCKET      the bucket name
//   R2_PUBLIC_BASE the public address of the bucket, such as
//                  https://media.example.com or an r2.dev address
//
// When any one of them is missing, the app keeps the bytes in Postgres.
import crypto from 'node:crypto';

const REGION = 'auto';
const SERVICE = 's3';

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
    payloadHash,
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

/** The five values, or null when R2 is not configured. */
export function r2Config() {
  const accountId = String(process.env.R2_ACCOUNT_ID ?? '').trim();
  const accessKeyId = String(process.env.R2_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = String(process.env.R2_SECRET_ACCESS_KEY ?? '').trim();
  const bucket = String(process.env.R2_BUCKET ?? '').trim();
  const publicBase = String(process.env.R2_PUBLIC_BASE ?? '').trim().replace(/\/+$/, '');
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBase) return null;
  return { accountId, accessKeyId, secretAccessKey, bucket, publicBase };
}

export function r2Enabled() {
  return r2Config() !== null;
}

/** Stores one object and returns its public address. */
export async function putObject(key, body, { contentType, cacheControl } = {}) {
  const config = r2Config();
  if (!config) throw new Error('R2 is not configured.');

  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  const path = `/${config.bucket}/${key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')}`;
  const payloadHash = sha256Hex(body);
  const headers = {
    'content-type': contentType ?? 'application/octet-stream',
    'x-amz-content-sha256': payloadHash,
  };
  if (cacheControl) headers['cache-control'] = cacheControl;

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

  const answer = await fetch(`https://${host}${path}`, {
    method: 'PUT',
    headers: outgoing,
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!answer.ok) {
    const detail = await answer.text().catch(() => '');
    throw new Error(`R2 said ${answer.status} ${detail.slice(0, 200)}`);
  }

  return `${config.publicBase}/${key}`;
}
