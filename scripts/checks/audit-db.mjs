// Disposable-Postgres regression checks for the audit fixes.
import assert from 'node:assert/strict';
import test from 'node:test';

const dbUrl = String(process.env.DATABASE_URL ?? '').trim();
const localDb = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(dbUrl);
if (!localDb) {
  console.error('Use a disposable local Postgres with DATABASE_URL.');
  process.exit(1);
}

const db = await import('../../server/db.mjs');
const { acceptSecondFactor } = await import('../../server/api/security.mjs');
const { codeFor, generateSecret } = await import('../../server/totp.mjs');
await db.initDb();

test.after(async () => {
  try {
    await db.run('DELETE FROM users WHERE id LIKE $1', [`audit_totp_${runId}%`]);
  } catch {
    /* cleanup is best effort */
  }
  await db.closeDb();
});

const runId = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
const userId = `audit_totp_${runId}`;
const secret = generateSecret();
await db.run(
  `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
                      totp_secret, totp_enabled, recovery_codes)
   VALUES ($1, $2, 'Audit TOTP', 'x', '#3ee0bb', '1000', 'online', $3, $4, TRUE, '[]')`,
  [userId, `audit_totp_${String(Date.now()).slice(-10)}`, Date.now(), secret],
);

test('a TOTP code can be used only once', async () => {
  // Do not start the two calls on a 30-second boundary.
  const remaining = 30_000 - (Date.now() % 30_000);
  if (remaining < 2_000) await new Promise((resolve) => setTimeout(resolve, remaining + 50));
  const code = codeFor(secret, Date.now());
  const row = { id: userId, totp_secret: secret, recovery_codes: '[]' };
  assert.equal(await acceptSecondFactor(row, code), true);
  assert.equal(await acceptSecondFactor(row, code), false);
  const stored = await db.one('SELECT totp_last_step FROM users WHERE id = $1', [userId]);
  assert.ok(Number.isInteger(stored.totp_last_step) && stored.totp_last_step > 0);
});

test('migration 0014 columns exist with safe defaults', async () => {
  const columns = await db.all(
    `SELECT column_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_name = 'users'
        AND column_name IN ('totp_last_step', 'stripe_subscription_event_at')
      ORDER BY column_name`,
  );
  assert.equal(columns.length, 2);
  const eventAt = columns.find((row) => row.column_name === 'stripe_subscription_event_at');
  assert.equal(eventAt.is_nullable, 'NO');
  assert.match(String(eventAt.column_default), /^0/);
  const version = await db.one("SELECT checksum FROM schema_migrations WHERE version = '0014'");
  assert.match(String(version?.checksum ?? ''), /^[a-f0-9]{64}$/);
});
