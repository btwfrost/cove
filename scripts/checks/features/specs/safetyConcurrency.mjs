// Cross-process operator safety races and rollback. Run through features.mjs,
// or directly against a local disposable Postgres with:
// DATABASE_URL=postgres://... node scripts/checks/features/specs/safetyConcurrency.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { apiFetch, createSocketFor, createUserWithSession, freePort, sleep } from '../helpers.mjs';

async function startPeer(port, otherPort) {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      COVE_PORT: String(port),
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      SITE_ORIGIN: base,
      OPERATOR_USERNAME: 'feature_owner',
      COVE_PEERS: `http://127.0.0.1:${otherPort}`,
      COVE_BUS_SECRET: 'safety-concurrency-test-secret-0123456789',
      MAIL_API_KEY: '',
      MAIL_SECRET_API: '',
      MAILJET_API_KEY: '',
      MAILJET_SECRET_KEY: '',
      R2_ACCOUNT_ID: '',
      R2_ACCESS_KEY_ID: '',
      R2_SECRET_ACCESS_KEY: '',
      R2_BUCKET: '',
      COVE_HELPER_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += String(chunk); });
  child.stderr.on('data', (chunk) => { logs += String(chunk); });
  child.on('error', (error) => { logs += error.message; });
  for (let i = 0; i < 150; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return { base, child };
    } catch {
      // Server is still starting.
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error(`safety peer server did not start: ${logs.slice(-2000)}`);
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(1500)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function post(base, path, cookie, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, data: await response.json() };
}

async function waitForBlockedWrites(db, count) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const row = await db.one(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query LIKE '%suspended_until%FOR UPDATE%'`,
    );
    if (Number(row?.n) >= count) return;
    await sleep(25);
  }
  throw new Error(`expected ${count} locked safety request(s)`);
}

async function auditFor(db, id) {
  return db.all(
    `SELECT action, reason, detail, created_at FROM operator_audit
      WHERE target_id = $1 ORDER BY created_at`,
    [id],
  );
}

export async function runSafetyConcurrencyChecks(ctx) {
  const { db, owner, password, hashPassword } = ctx;
  const target = await createUserWithSession(db, hashPassword(password), 'sc_race');
  const rollback = await createUserWithSession(db, hashPassword(password), 'sc_rollback');
  const portA = await freePort();
  let portB = await freePort();
  while (portB === portA) portB = await freePort();
  const first = await startPeer(portA, portB);
  let peer;
  try {
    peer = await startPeer(portB, portA);
  } catch (error) {
    await stopServer(first.child);
    throw error;
  }
  const base = first.base;
  const suspensionPath = `/api/admin/users/${target.id}/suspend`;
  const unsuspensionPath = `/api/admin/users/${target.id}/unsuspend`;
  const marker = crypto.randomBytes(6).toString('hex');
  const trigger = `check_audit_fail_${marker}`;
  const failFunction = `check_audit_failure_${marker}`;
  let triggerCreated = false;
  let socket;
  let targetSocket;
  let newSocket;
  try {
    targetSocket = await createSocketFor(peer.base)(target.cookie);
    // Hold the target row while both servers queue their actions. Starting the
    // suspend first makes the commit order known without relying on timing.
    const locker = await db.pool.connect();
    let suspend;
    let unsuspend;
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target.id]);
      suspend = post(base, suspensionPath, owner, { reason: 'Ordered race', durationHours: 1 });
      await waitForBlockedWrites(db, 1);
      unsuspend = post(peer.base, unsuspensionPath, owner);
      await waitForBlockedWrites(db, 2);
      await locker.query('COMMIT');
    } catch (error) {
      await locker.query('ROLLBACK').catch(() => undefined);
      await Promise.allSettled([suspend, unsuspend].filter(Boolean));
      throw error;
    } finally {
      locker.release();
    }
    const [setResult, clearResult] = await Promise.all([suspend, unsuspend]);
    assert.equal(setResult.status, 200, 'the first server suspends the person');
    assert.equal(clearResult.status, 200, 'the second server clears that suspension');
    const finalUser = await db.one('SELECT suspended_at FROM users WHERE id = $1', [target.id]);
    assert.equal(finalUser.suspended_at, null, 'the later clear wins');
    const orderedAudit = await auditFor(db, target.id);
    assert.equal(orderedAudit.length, 2, 'both committed actions have audit entries');
    assert.deepEqual(orderedAudit.map((row) => row.action), ['suspend_user', 'unsuspend_user'],
      'audit ordering matches the committed actions');
    assert.ok(orderedAudit[1].created_at > orderedAudit[0].created_at,
      'successive actions have distinct audit timestamps');
    assert.equal(orderedAudit.find((row) => row.action === 'unsuspend_user')?.detail,
      'Suspension cleared', 'the second server audited the state after the first commit');
    assert.match(orderedAudit.find((row) => row.action === 'suspend_user')?.detail ?? '',
      /Account was not suspended/, 'the first action records the prior state');
    assert.equal(await db.one('SELECT token FROM sessions WHERE user_id = $1', [target.id]), null,
      'the committed suspension revoked the old session');
    const closed = await Promise.race([targetSocket.closed, sleep(6000).then(() => 0)]);
    assert.equal(closed, 4401, 'the revoked session socket closes on the other machine');
    const freshLogin = await apiFetch(peer.base, '/api/auth/login', {
      method: 'POST', body: { username: target.username, password },
    });
    assert.equal(freshLogin.status, 200, 'the account can sign in after the ordered clear');
    newSocket = await createSocketFor(peer.base)(freshLogin.cookie);
    await sleep(350);
    assert.equal(newSocket.ws.readyState, 1, 'revoking the old session leaves a new login open');

    // Two simultaneous writes must agree on which state each changed.
    const [firstSet, secondSet] = await Promise.all([
      post(base, suspensionPath, owner, { reason: 'Race alpha', durationHours: 1 }),
      post(peer.base, suspensionPath, owner, { reason: 'Race beta', durationHours: 2 }),
    ]);
    assert.equal(firstSet.status, 200);
    assert.equal(secondSet.status, 200);
    const concurrent = (await auditFor(db, target.id)).filter((row) =>
      row.action === 'suspend_user' && ['Race alpha', 'Race beta'].includes(row.reason),
    );
    assert.equal(concurrent.length, 2);
    assert.ok(concurrent[1].created_at > concurrent[0].created_at,
      'concurrent audit rows have a definite order');
    const replaced = concurrent.filter((row) => row.detail.includes('Replaced an active suspension'));
    const created = concurrent.filter((row) => row.detail.includes('Account was not suspended'));
    assert.equal(replaced.length, 1, 'one concurrent suspend replaced the first committed suspension');
    assert.equal(created.length, 1, 'one concurrent suspend saw the cleared account');
    const winner = await db.one('SELECT suspension_reason FROM users WHERE id = $1', [target.id]);
    assert.equal(winner.suspension_reason, replaced[0].reason, 'the later audit matches stored state');

    const [firstClear, secondClear] = await Promise.all([
      post(base, unsuspensionPath, owner),
      post(peer.base, unsuspensionPath, owner),
    ]);
    assert.equal(firstClear.status, 200);
    assert.equal(secondClear.status, 200);
    const clears = (await auditFor(db, target.id)).filter((row) => row.action === 'unsuspend_user');
    assert.equal(clears.filter((row) => row.detail === 'Suspension cleared').length, 2);
    assert.equal(clears.filter((row) => row.detail === 'Account was not suspended').length, 1,
      'the later concurrent clear accurately reports no active suspension');

    // Run the opposite ordering too: clear first, then suspend on the peer.
    const reverseLocker = await db.pool.connect();
    let reverseClear;
    let reverseSet;
    try {
      await reverseLocker.query('BEGIN');
      await reverseLocker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target.id]);
      reverseClear = post(base, unsuspensionPath, owner);
      await waitForBlockedWrites(db, 1);
      reverseSet = post(peer.base, suspensionPath, owner, { reason: 'Reverse race', durationHours: 1 });
      await waitForBlockedWrites(db, 2);
      await reverseLocker.query('COMMIT');
    } catch (error) {
      await reverseLocker.query('ROLLBACK').catch(() => undefined);
      await Promise.allSettled([reverseClear, reverseSet].filter(Boolean));
      throw error;
    } finally {
      reverseLocker.release();
    }
    const [reverseClearResult, reverseSetResult] = await Promise.all([reverseClear, reverseSet]);
    assert.equal(reverseClearResult.status, 200);
    assert.equal(reverseSetResult.status, 200);
    const reverseUser = await db.one('SELECT suspension_reason FROM users WHERE id = $1', [target.id]);
    assert.equal(reverseUser.suspension_reason, 'Reverse race', 'the later suspension wins');
    const allReverseAudit = await auditFor(db, target.id);
    const reverseAudit = allReverseAudit.at(-1);
    assert.equal(reverseAudit?.reason, 'Reverse race');
    assert.equal(allReverseAudit.at(-2)?.detail, 'Account was not suspended');
    assert.match(reverseAudit?.detail ?? '', /Account was not suspended/);

    const now = Date.now();
    await db.run('INSERT INTO login_challenges (token, user_id, expires_at) VALUES ($1, $2, $3)',
      [`challenge_${marker}`, rollback.id, now + 60_000]);
    await db.run(
      'INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, 0, $4)',
      [rollback.id, 'test-hash', now + 60_000, now],
    );
    socket = await createSocketFor(base)(rollback.cookie);

    // The trigger applies only to this throwaway account. The real audit
    // INSERT fails inside the app's transaction, after session deletion.
    await db.run(`CREATE FUNCTION ${failFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.target_id = '${rollback.id}' THEN
          RAISE EXCEPTION 'intentional audit failure';
        END IF;
        RETURN NEW;
      END $$`);
    try {
      await db.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON operator_audit
        FOR EACH ROW EXECUTE FUNCTION ${failFunction}()`);
      triggerCreated = true;
      const failedSuspend = await post(base, `/api/admin/users/${rollback.id}/suspend`, owner, {
        reason: 'Rollback check', durationHours: 1,
      });
      assert.equal(failedSuspend.status, 500, 'an audit failure returns a server error');
      const rolledBack = await db.one(
        'SELECT suspended_at, suspended_until, suspension_reason, suspended_by FROM users WHERE id = $1',
        [rollback.id],
      );
      assert.deepEqual(rolledBack,
        { suspended_at: null, suspended_until: null, suspension_reason: null, suspended_by: null },
        'all suspension fields roll back');
      assert.ok(await db.one('SELECT token FROM sessions WHERE token = $1', [rollback.token]),
        'the session deletion rolls back');
      assert.ok(await db.one('SELECT token FROM login_challenges WHERE user_id = $1', [rollback.id]),
        'the login challenge deletion rolls back');
      assert.ok(await db.one('SELECT user_id FROM password_resets WHERE user_id = $1', [rollback.id]),
        'the password reset deletion rolls back');
      assert.equal((await auditFor(db, rollback.id)).length, 0, 'no audit row is committed');
      assert.equal((await apiFetch(base, '/api/bootstrap', { cookie: rollback.cookie })).status, 200,
        'the existing session still works after rollback');
      assert.equal(socket.ws.readyState, 1, 'the active socket stays open after rollback');

      await db.run(
        `UPDATE users SET suspended_at = $1, suspended_until = $2,
          suspension_reason = 'Prior suspension', suspended_by = $3 WHERE id = $4`,
        [now, now + 60_000, ctx.ownerId, rollback.id],
      );
      const failedClear = await post(peer.base, `/api/admin/users/${rollback.id}/unsuspend`, owner);
      assert.equal(failedClear.status, 500, 'an audit failure also rejects a clear');
      const retained = await db.one(
        'SELECT suspended_at, suspended_until, suspension_reason, suspended_by FROM users WHERE id = $1',
        [rollback.id],
      );
      assert.deepEqual(retained,
        { suspended_at: now, suspended_until: now + 60_000, suspension_reason: 'Prior suspension', suspended_by: ctx.ownerId },
        'the original suspension survives the failed clear');
      assert.equal((await auditFor(db, rollback.id)).length, 0, 'the failed clear writes no audit row');
    } finally {
      if (triggerCreated) await db.run(`DROP TRIGGER IF EXISTS ${trigger} ON operator_audit`);
      await db.run(`DROP FUNCTION IF EXISTS ${failFunction}()`);
    }
  } finally {
    socket?.ws.close();
    targetSocket?.ws.close();
    newSocket?.ws.close();
    await stopServer(peer.child);
    await stopServer(first.child);
  }
}

// Keep the spec runnable on its own without adding another project file.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { default: test } = await import('node:test');
  const { ALLOWED, SKIP, createFeatureContext } = await import('../setup.mjs');
  test('operator safety concurrency and audit rollback', { skip: ALLOWED ? false : SKIP }, async (t) => {
    await runSafetyConcurrencyChecks(await createFeatureContext(t));
  });
}
