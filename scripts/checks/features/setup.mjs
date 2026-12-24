// Throwaway database, real server process and signed-in accounts for the
// end-to-end feature checks.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED,
  SKIP,
  BASE_URL,
  sleep,
  freePort,
  adminClient,
  login,
  apiFetch,
  startDiscordMock,
  createSocketFor,
} from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

async function createFeatureContext(t) {
  const discordMock = await startDiscordMock();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dbName = `cove_features_${process.pid}`;
  const testUrl = new URL(BASE_URL);
  testUrl.pathname = `/${dbName}`;
  const admin = adminClient(BASE_URL);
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
    await discordMock.close().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);

  process.env.DATABASE_URL = testUrl.toString();
  db = await import('../../../server/db.mjs');
  await db.initDb();
  const { hashPassword } = await import('../../../server/auth.mjs');

  const now = Date.now();
  const ownerId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const password = 'cove-test-123';
  for (const [id, username, name] of [
    [ownerId, 'feature_owner', 'Feature Owner'],
    [memberId, 'feature_member', 'Feature Member'],
  ]) {
    await db.run(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, $3, $4, '#3ee0bb', '1000', 'online', $5)`,
      [id, username, name, hashPassword(password), now],
    );
  }

  let logs = '';
  child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: testUrl.toString(),
      COVE_PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      COVE_PERM_CACHE_MS: '0',
      SITE_ORIGIN: base,
      OPERATOR_USERNAME: 'feature_owner',
      COVE_ANALYTICS: 'on',
      COVE_RING_TIMEOUT_MS: '1500',
      DISCORD_API_BASE: discordMock.url,
      DISCORD_MEDIA_BASE: discordMock.url,
      FLY_REGION: 'iad',
      SFU_URL: 'https://sfu.test.local',
      SFU_URL_IAD: 'https://sfu-iad.test.local',
      SFU_API_KEY: 'cove-test-key',
      SFU_API_SECRET: 'cove-test-secret-0123456789abcdef',
      SFU_DM: '1',
      SFU_SERVER_API: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    logs += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });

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

  const owner = await login(base, 'feature_owner', password);
  const member = await login(base, 'feature_member', password);
  const freshBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(freshBoot.data.user.hasSentMessage, false, 'a fresh account has sent nothing yet');
  assert.equal(freshBoot.data.user.hasInvited, false, 'a fresh account has shared no invite yet');

  return {
    base,
    db,
    owner,
    member,
    ownerId,
    memberId,
    now,
    password,
    hashPassword,
    socketFor: createSocketFor(base),
  };
}

export { ALLOWED, SKIP, createFeatureContext };
