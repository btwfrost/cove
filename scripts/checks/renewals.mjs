// One renewal reminder per paid period, even when the mail service answer
// times out. Run with: npm run check:renewals
//
// The test uses a throwaway account in the local test database. It removes the
// account afterwards. Set COVE_TEST_DATABASE_URL to use another Postgres.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const TEST_DB = String(
  process.env.COVE_TEST_DATABASE_URL ?? 'postgres://postgres:test@127.0.0.1:55433/postgres',
).trim();
process.env.DATABASE_URL = TEST_DB;

const { initDb, one, run, closeDb } = await import('../../server/db.mjs');
const { runRenewalReminders } = await import('../../server/renewals.mjs');

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();

test.after(async () => {
  await closeDb();
});

test('a timeout does not send the same reminder again', async (t) => {
  await initDb();

  const id = randomUUID();
  const username = `renewal_test_${id.slice(0, 8)}`;
  const period = now + 2 * DAY;
  await run(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        email, email_verified, plan, plan_renews_at)
     VALUES ($1, $2, 'Renewal Test', 'x', '#3ee0bb', '1000', 'online', $3, $4, true, 'plus', $5)`,
    [id, username, now, `${username}@example.com`, period],
  );
  t.after(async () => {
    await run('DELETE FROM users WHERE id = $1', [id]);
  });

  const sends = [];
  const timeout = async (mail) => {
    sends.push(mail);
    return { ok: false, error: 'The mail service did not answer.' };
  };
  const deps = { mailConfigured: () => true, sendMail: timeout };

  const first = await runRenewalReminders(now, deps);
  assert.equal(first.due, 1, 'the reminder is due');
  assert.equal(first.sent, 0, 'the timeout sends nothing');
  assert.equal(sends.length, 1);

  const second = await runRenewalReminders(now, deps);
  assert.equal(second.due, 0, 'the claim is kept after the timeout');
  assert.equal(second.sent, 0);
  assert.equal(sends.length, 1, 'the account gets one reminder for the period');

  const row = await one(
    'SELECT renewal_reminder_for FROM users WHERE id = $1',
    [id],
  );
  assert.equal(Number(row.renewal_reminder_for), period, 'the claim names the paid period');
});

test('the next paid period gets its own reminder', async (t) => {
  await initDb();

  const id = randomUUID();
  const username = `renewal_test_${id.slice(0, 8)}`;
  const period = now + 2 * DAY;
  await run(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        email, email_verified, plan, plan_renews_at, renewal_reminder_for, renewal_reminder_at)
     VALUES ($1, $2, 'Renewal Test', 'x', '#3ee0bb', '1000', 'online', $3, $4, true, 'plus', $5, $5, $3)`,
    [id, username, now, `${username}@example.com`, period],
  );
  t.after(async () => {
    await run('DELETE FROM users WHERE id = $1', [id]);
  });

  let sends = 0;
  const ok = async () => {
    sends += 1;
    return { ok: true };
  };
  const deps = { mailConfigured: () => true, sendMail: ok };

  const samePeriod = await runRenewalReminders(now, deps);
  assert.equal(samePeriod.due, 0, 'a claimed period sends nothing');

  const nextPeriod = period + 60_000;
  await run('UPDATE users SET plan_renews_at = $1 WHERE id = $2', [nextPeriod, id]);
  const next = await runRenewalReminders(now, deps);
  assert.equal(next.due, 1, 'a new renewal date is a new period');
  assert.equal(next.sent, 1);
  assert.equal(sends, 1);

  const row = await one(
    'SELECT renewal_reminder_for FROM users WHERE id = $1',
    [id],
  );
  assert.equal(Number(row.renewal_reminder_for), nextPeriod);
});
