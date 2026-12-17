// A seeded restore drill for CI. This script creates and drops only the
// randomly named databases it owns. It never accepts a remote Postgres host.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { applyMigrations } from '../../server/migrations.mjs';

const url = String(process.env.DATABASE_URL ?? '').trim();
let parsed;
try { parsed = new URL(url); } catch { throw new Error('Set DATABASE_URL to a local disposable Postgres.'); }
if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
  throw new Error('The seeded restore drill accepts only a local Postgres host.');
}
const database = `cove_restore_fixture_${crypto.randomBytes(8).toString('hex')}`;
const sourceUrl = new URL(parsed);
sourceUrl.pathname = `/${database}`;
const admin = new pg.Client({ connectionString: url });
let created = false;
let source;
let exitCode = 1;
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  source = new pg.Client({ connectionString: sourceUrl.toString() });
  await source.connect();
  await applyMigrations(source);
  const now = Date.now();
  const operator = crypto.randomUUID();
  const target = crypto.randomUUID();
  const guild = crypto.randomUUID();
  await source.query(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     VALUES ($1, 'fixture_op', 'Fixture Operator', 'x', '#3ee0bb', '1001', 'offline', $3),
            ($2, 'fixture_target', 'Fixture Target', 'x', '#3ee0bb', '1002', 'offline', $3)`,
    [operator, target, now],
  );
  await source.query(
    `UPDATE users SET suspended_at = $1, suspended_until = $2,
     suspension_reason = 'Fixture suspension', suspended_by = $3 WHERE id = $4`,
    [now, now + 86_400_000, operator, target],
  );
  await source.query(
    `INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
     VALUES ($1, 'Fixture server', '#3ee0bb', $2, $3)`,
    [guild, operator, now],
  );
  await source.query(
    `INSERT INTO guild_bans (guild_id, user_id, banned_by, reason, created_at)
     VALUES ($1, $2, $3, 'Fixture ban', $4)`,
    [guild, target, operator, now],
  );
  await source.query(
    `INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [guild, target, now + 3_600_000, operator, now],
  );
  await source.query(
    `INSERT INTO operator_audit
     (id, actor_id, actor_name, action, target_type, target_id, target_name, reason, detail, created_at)
     VALUES ($1, $2, 'fixture_op', 'suspend_user', 'user', $3, '@fixture_target', 'Fixture suspension', 'Suspended', $4)`,
    [crypto.randomUUID(), operator, target, now],
  );
  await source.end();
  source = null;
  const child = spawn(process.execPath, ['scripts/checks/restore-drill.mjs'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: sourceUrl.toString(),
      RESTORE_DATABASE_URL: url,
      COVE_RESTORE_ALLOW_EMPTY_SAFETY: '',
      R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '', R2_ENDPOINT: '',
    },
  });
  exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
} finally {
  if (source) await source.end().catch(() => undefined);
  if (created) {
    try { await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`); }
    catch { console.error('Could not remove the seeded restore database.'); exitCode = 1; }
  }
  await admin.end().catch(() => undefined);
}
process.exitCode = exitCode;
