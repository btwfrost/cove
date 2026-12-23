// Integration check for alerts that target a person with no open app or tab.
//
//   npm run check:closed-alerts
//
// Starts the real server on a throwaway database with test VAPID keys. An ESM
// loader swaps in a capture module that keeps web-push's real aes128gcm
// encryption and VAPID signing, but records the request instead of sending it
// to a real browser push service. The check proves that a call ring and a
// direct message both create a signed, encrypted push for an offline member,
// and that unsubscribing stops it. It does not prove delivery by FCM.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import bcrypt from 'bcryptjs';
import * as webpushModule from 'web-push';
import {
  ALLOWED,
  SKIP,
  BASE_URL,
  adminClient,
  apiFetch,
  createSocketFor,
  createUserWithSession,
  freePort,
  sleep,
} from './features/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REGISTER = pathToFileURL(path.join(ROOT, 'scripts/checks/push-capture-register.mjs')).href;
const webpush = webpushModule.default ?? webpushModule;

function readCapture(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitForCapture(file, match, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = readCapture(file).find(match);
    if (found) return found;
    await sleep(50);
  }
  throw new Error(`no matching push was captured; saw ${readCapture(file).length} request(s)`);
}

function header(headers, name) {
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

test('closed-app call and DM alerts are sent and can be turned off', { skip: ALLOWED ? false : SKIP }, async (t) => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dbName = `cove_closed_alerts_${process.pid}`;
  const testUrl = new URL(BASE_URL);
  testUrl.pathname = `/${dbName}`;
  const admin = adminClient(BASE_URL);
  const captureFile = path.join(os.tmpdir(), `cove-push-capture-${process.pid}.jsonl`);
  fs.writeFileSync(captureFile, '');
  let child = null;
  let db = null;

  t.after(async () => {
    if (child) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(1200)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (db) await db.closeDb().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
    fs.rmSync(captureFile, { force: true });
  });

  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);

  process.env.DATABASE_URL = testUrl.toString();
  db = await import('../../server/db.mjs');
  await db.initDb();

  const hashPassword = (password) => bcrypt.hashSync(password, 4);
  const owner = await createUserWithSession(db, hashPassword('test'), 'alert_caller');
  const member = await createUserWithSession(db, hashPassword('test'), 'alert_callee');
  await db.run("UPDATE users SET status = 'online' WHERE id = ANY($1::text[])", [
    [owner.id, member.id],
  ]);
  await db.run(
    `INSERT INTO friendships (id, requester_id, addressee_id, status, created_at)
     VALUES ($1, $2, $3, 'accepted', $4)`,
    [crypto.randomUUID(), owner.id, member.id, Date.now()],
  );

  const vapid = webpush.generateVAPIDKeys();
  let logs = '';
  child = spawnServer();

  function spawnServer() {
    const proc = spawn(process.execPath, ['--import', REGISTER, 'server/index.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: testUrl.toString(),
        COVE_PORT: String(port),
        HOST: '127.0.0.1',
        NODE_ENV: 'test',
        COVE_PERM_CACHE_MS: '0',
        SITE_ORIGIN: base,
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: 'mailto:test@covevoice.com',
        COVE_PUSH_CAPTURE: captureFile,
        COVE_RING_TIMEOUT_MS: '20000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (chunk) => {
      logs += String(chunk);
    });
    proc.stderr.on('data', (chunk) => {
      logs += String(chunk);
    });
    return proc;
  }

  let ready = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/config`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* still starting */
    }
    await sleep(100);
  }
  assert.ok(ready, `the test server did not start:\n${logs}`);

  const key = await apiFetch(base, '/api/push/key');
  assert.equal(key.status, 200);
  assert.equal(key.data.enabled, true, 'the test server has push keys');
  assert.equal(key.data.publicKey, vapid.publicKey);

  // A real browser subscription shape: P-256 public key and 16-byte auth secret.
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/closed-app-check';
  const subscription = {
    endpoint,
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url'),
    },
  };

  const badEndpoint = await apiFetch(base, '/api/push/subscribe', {
    method: 'POST',
    cookie: member.cookie,
    body: { ...subscription, endpoint: 'https://evil.example/push' },
  });
  assert.equal(badEndpoint.status, 400, 'a non-browser push endpoint is rejected');

  const saved = await apiFetch(base, '/api/push/subscribe', {
    method: 'POST',
    cookie: member.cookie,
    body: subscription,
  });
  assert.equal(saved.status, 200, `save subscription: ${JSON.stringify(saved.data)}`);

  const dmOpen = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: owner.cookie,
    body: { userId: member.id },
  });
  assert.equal(dmOpen.status, 201, `open DM: ${JSON.stringify(dmOpen.data)}`);
  const dmId = dmOpen.data.dm.id;

  // The member has no page and no WebSocket: the app is closed.
  const ownerSocket = await createSocketFor(base)(owner.cookie);
  try {
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: `dm:${dmId}` }));
    await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === `dm:${dmId}`,
      4000,
    );

    const callPush = await waitForCapture(
      captureFile,
      (entry) => entry.payload?.tag === `call-${dmId}`,
    );
    assert.equal(callPush.payload.title, 'Incoming call');
    assert.equal(callPush.payload.body, `${owner.displayName} is calling you`);
    assert.equal(callPush.payload.url, `/dm/${dmId}`);
    assert.equal(callPush.endpoint, endpoint);
    assert.match(header(callPush.headers, 'authorization'), /^vapid t=/);
    assert.equal(header(callPush.headers, 'content-encoding'), 'aes128gcm');
    assert.ok(callPush.bodyLength > 100, 'the push body is encrypted');
    assert.match(callPush.bodySha256, /^[0-9a-f]{64}$/);

    const messageText = 'Hello from a closed tab';
    const sentMessage = await apiFetch(base, `/api/dms/${dmId}/messages`, {
      method: 'POST',
      cookie: owner.cookie,
      body: { content: messageText },
    });
    assert.equal(sentMessage.status, 201, `send DM: ${JSON.stringify(sentMessage.data)}`);

    const dmPush = await waitForCapture(
      captureFile,
      (entry) => entry.payload?.tag === `dm-${dmId}`,
    );
    assert.equal(dmPush.payload.title, owner.displayName);
    assert.equal(dmPush.payload.body, messageText);
    assert.equal(dmPush.payload.url, `/dm/${dmId}`);
    assert.match(header(dmPush.headers, 'authorization'), /^vapid t=/);
    assert.equal(header(dmPush.headers, 'content-encoding'), 'aes128gcm');

    const beforeOff = readCapture(captureFile).length;
    const removed = await apiFetch(base, '/api/push/unsubscribe', {
      method: 'POST',
      cookie: member.cookie,
      body: { endpoint },
    });
    assert.equal(removed.status, 200, 'the device can unsubscribe');
    const quiet = await apiFetch(base, `/api/dms/${dmId}/messages`, {
      method: 'POST',
      cookie: owner.cookie,
      body: { content: 'No push after turning alerts off' },
    });
    assert.equal(quiet.status, 201);
    await sleep(700);
    assert.equal(
      readCapture(captureFile).length,
      beforeOff,
      'no push is sent after the device unsubscribes',
    );
    console.log(
      `closed alerts ok: call push tag=${callPush.payload.tag} dm push tag=${dmPush.payload.tag} encrypted=${callPush.bodyLength}b`,
    );
  } finally {
    ownerSocket.ws.close();
  }
});
