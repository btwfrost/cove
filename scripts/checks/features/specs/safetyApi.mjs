// Operator safety API checks: refusals, input limits, account and bot effects,
// scheduled message blocking, audit entries and secret leaks.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, createUserWithSession, sleep } from '../helpers.mjs';

const BASE_PASSWORD = 'cove-test-123';

async function makeUser(ctx, label) {
  const user = await createUserWithSession(
    ctx.db,
    ctx.hashPassword(ctx.password ?? BASE_PASSWORD),
    `sa_${label}`,
    Date.now(),
  );
  return { ...user, password: ctx.password ?? BASE_PASSWORD };
}

async function waitFor(check, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}

export async function runSafetyApiChecks(ctx) {
  const { base, db, owner, ownerId, memberId, guild, general } = ctx;
  const suffix = crypto.randomBytes(3).toString('hex');

  /* --------------------------------------------- unauthenticated refusals */
  for (const pathname of ['/api/admin/users', '/api/admin/servers', '/api/admin/audit']) {
    const response = await apiFetch(base, pathname);
    assert.ok(
      [401, 403].includes(response.status),
      `${pathname} refuses a signed-out request (${response.status})`,
    );
  }
  const anonSuspend = await apiFetch(base, `/api/admin/users/${ownerId}/suspend`, {
    method: 'POST',
    body: { reason: 'not signed in', durationHours: 1 },
  });
  assert.ok([401, 403].includes(anonSuspend.status), 'signed-out suspension is refused');

  /* ------------------------------------------------ normal account matrix */
  const normal = await makeUser(ctx, 'normal');
  const normalGets = [
    '/api/admin/users',
    '/api/admin/servers',
    '/api/admin/audit',
    '/api/admin/directory',
    '/api/admin/metrics?days=1',
    '/api/reports',
    '/api/contact',
  ];
  for (const pathname of normalGets) {
    const response = await apiFetch(base, pathname, { cookie: normal.cookie });
    assert.equal(response.status, 403, `normal account cannot read ${pathname}`);
  }
  const normalWrites = [
    ['POST', `/api/admin/users/${memberId}/suspend`, { reason: 'not allowed', durationHours: 1 }],
    ['POST', `/api/admin/users/${memberId}/unsuspend`, null],
    ['POST', '/api/admin/servers/not-real/delete', { reason: 'not allowed' }],
    ['POST', '/api/admin/messages/not-real/delete', {}],
    ['POST', '/api/admin/dm-messages/not-real/delete', {}],
  ];
  for (const [method, pathname, body] of normalWrites) {
    const response = await apiFetch(base, pathname, {
      method,
      cookie: normal.cookie,
      body: body ?? undefined,
    });
    assert.equal(response.status, 403, `normal account cannot call ${method} ${pathname}`);
  }

  /* ------------------------------------------------ operator self refusals */
  const selfSuspend = await apiFetch(base, `/api/admin/users/${ownerId}/suspend`, {
    method: 'POST',
    cookie: owner,
    body: { reason: 'self suspend check', durationHours: 1 },
  });
  assert.equal(selfSuspend.status, 400, 'the operator cannot suspend itself');
  const selfUnsuspend = await apiFetch(base, `/api/admin/users/${ownerId}/unsuspend`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(selfUnsuspend.status, 400, 'the operator account cannot be changed');

  const ownerBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  const ownedGuild = (ownerBoot.data?.guilds ?? []).find((entry) => entry.role === 'owner');
  assert.ok(ownedGuild, 'the operator has a server to check');
  const removeOwned = await apiFetch(base, `/api/admin/servers/${ownedGuild.id}/delete`, {
    method: 'POST',
    cookie: owner,
    body: { reason: 'Operator server check' },
  });
  assert.equal(removeOwned.status, 400, 'the operator cannot take down its own server');

  /* ------------------------------------------------------ missing targets */
  const missingSuspend = await apiFetch(base, '/api/admin/users/not-a-user/suspend', {
    method: 'POST',
    cookie: owner,
    body: { reason: 'Missing target', durationHours: 1 },
  });
  assert.equal(missingSuspend.status, 404);
  for (const pathname of [
    '/api/admin/servers/not-real/delete',
    '/api/admin/messages/not-real/delete',
    '/api/admin/dm-messages/not-real/delete',
  ]) {
    const response = await apiFetch(base, pathname, {
      method: 'POST',
      cookie: owner,
      body: { reason: 'Missing target' },
    });
    assert.equal(response.status, 404, `${pathname} refuses a missing target`);
  }

  /* ------------------------------------------------------ bot target + input limits */
  const botOwner = await makeUser(ctx, 'bot');
  await db.run('UPDATE users SET is_bot = TRUE WHERE id = $1', [botOwner.id]);
  const botSuspend = await apiFetch(base, `/api/admin/users/${botOwner.id}/suspend`, {
    method: 'POST',
    cookie: owner,
    body: { reason: 'Bot target check', durationHours: 1 },
  });
  assert.equal(botSuspend.status, 400, 'a bot account cannot be suspended here');

  const target = await makeUser(ctx, 'target');
  const badSuspensions = [
    { reason: 'no', durationHours: 1 },
    { reason: '', durationHours: null },
    { reason: 'Valid reason', durationHours: 0 },
    { reason: 'Valid reason', durationHours: 8761 },
    { reason: 'Valid reason', durationHours: 1.5 },
    { reason: 'Valid reason', durationHours: 'abc' },
    { reason: 'Valid reason' },
  ];
  for (const body of badSuspensions) {
    const response = await apiFetch(base, `/api/admin/users/${target.id}/suspend`, {
      method: 'POST',
      cookie: owner,
      body,
    });
    assert.equal(
      response.status,
      400,
      `bad suspension input is refused: ${JSON.stringify(body)}`,
    );
  }

  /* ------------------------------------------- target setup: guild, bot, scheduled */
  assert.ok(guild && general, 'the shared safety guild has a text channel');
  const safetyGuild = guild;
  let invite = safetyGuild.inviteCode;
  if (!invite) {
    const settings = await apiFetch(base, `/api/guilds/${safetyGuild.id}/settings`, {
      cookie: owner,
    });
    invite = settings.data?.invites?.[0]?.code;
  }
  assert.ok(invite, 'the safety guild has an invite');
  const joined = await apiFetch(base, `/api/invites/${invite}`, {
    method: 'POST',
    cookie: target.cookie,
  });
  assert.equal(joined.status, 200, `target joins guild: ${JSON.stringify(joined.data)}`);
  const textChannel = general;

  const madeBot = await apiFetch(base, '/api/bots', {
    method: 'POST',
    cookie: target.cookie,
    body: { name: `Safety helper ${suffix}`, username: `sbot_${suffix}` },
  });
  assert.equal(madeBot.status, 201, `make bot: ${JSON.stringify(madeBot.data)}`);
  const botToken = madeBot.data.token;
  assert.ok(botToken, 'the bot has a token');
  const botBefore = await fetch(`${base}/api/bot/me`, {
    headers: { Authorization: `Bearer ${botToken}` },
  });
  assert.equal(botBefore.status, 200, 'the bot token works before suspension');

  const scheduledText = `Scheduled while suspended ${suffix}`;
  const scheduledAt = Date.now() + 1800;
  const queued = await apiFetch(base, '/api/scheduled', {
    method: 'POST',
    cookie: target.cookie,
    body: {
      scope: 'channel',
      targetId: textChannel.id,
      content: scheduledText,
      sendAt: scheduledAt,
    },
  });
  assert.equal(queued.status, 201, `queue scheduled message: ${JSON.stringify(queued.data)}`);
  const scheduledId = queued.data.scheduled.id;

  /* -------------------------------------------------- suspend, effects, audit */
  const firstSuspend = await apiFetch(base, `/api/admin/users/${target.id}/suspend`, {
    method: 'POST',
    cookie: owner,
    body: { reason: `Matrix one ${suffix}`, durationHours: 24 },
  });
  assert.equal(firstSuspend.status, 200, `suspend target: ${JSON.stringify(firstSuspend.data)}`);
  assert.equal(firstSuspend.data.suspended, true);

  const deadSession = await apiFetch(base, '/api/bootstrap', { cookie: target.cookie });
  assert.equal(deadSession.status, 401, 'suspension deletes the active session');
  const blockedLogin = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: target.username, password: target.password },
  });
  assert.equal(blockedLogin.status, 403, 'a suspended account cannot sign in');
  assert.match(String(blockedLogin.data?.error), /suspended/i);
  const botBlocked = await fetch(`${base}/api/bot/me`, {
    headers: { Authorization: `Bearer ${botToken}` },
  });
  assert.equal(botBlocked.status, 401, 'a suspended owner blocks the bot token');

  const dueCleared = await waitFor(
    async () => {
      const row = await db.one(
        'SELECT count(*)::int AS n FROM scheduled_messages WHERE id = $1',
        [scheduledId],
      );
      return Number(row?.n ?? 0) === 0;
    },
    6500,
  );
  assert.equal(dueCleared, true, 'a due scheduled message is dropped while the author is suspended');
  const history = await apiFetch(base, `/api/channels/${textChannel.id}/messages`, {
    cookie: owner,
  });
  assert.equal(
    (history.data?.messages ?? []).some((entry) => entry.content === scheduledText),
    false,
    'the dropped scheduled message never reaches the channel',
  );

  const firstClear = await apiFetch(base, `/api/admin/users/${target.id}/unsuspend`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(firstClear.status, 200, 'the target can be unsuspended');
  const repeatClear = await apiFetch(base, `/api/admin/users/${target.id}/unsuspend`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(repeatClear.status, 200, 'clearing an inactive suspension is safe');
  const afterClear = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: target.username, password: target.password },
  });
  assert.equal(afterClear.status, 200, 'the account can sign in after unsuspend');

  const permanent = await apiFetch(base, `/api/admin/users/${target.id}/suspend`, {
    method: 'POST',
    cookie: owner,
    body: { reason: `Matrix permanent ${suffix}`, durationHours: null },
  });
  assert.equal(permanent.status, 200, 'a permanent suspension is accepted');
  assert.equal(permanent.data.suspendedUntil, null);
  const people = await apiFetch(base, `/api/admin/users?q=${encodeURIComponent(target.username)}`, {
    cookie: owner,
  });
  const listed = (people.data?.users ?? []).find((entry) => entry.id === target.id);
  assert.equal(listed?.suspended, true, 'the people list shows the suspended account');
  assert.equal(listed?.suspendedUntil, null, 'the people list shows a permanent suspension');
  const finalClear = await apiFetch(base, `/api/admin/users/${target.id}/unsuspend`, {
    method: 'POST',
    cookie: owner,
  });
  assert.equal(finalClear.status, 200, 'the permanent suspension can be cleared');

  const audit = await apiFetch(base, '/api/admin/audit', { cookie: owner });
  assert.equal(audit.status, 200, 'the operator reads the audit log');
  const targetAudit = (audit.data?.entries ?? []).filter((entry) => entry.targetId === target.id);
  const suspendEntries = targetAudit.filter((entry) => entry.action === 'suspend_user');
  const unsuspendEntries = targetAudit.filter((entry) => entry.action === 'unsuspend_user');
  assert.equal(suspendEntries.length, 2, 'each accepted suspension writes one audit entry');
  assert.equal(
    unsuspendEntries.length,
    3,
    'each accepted unsuspend call writes one audit entry',
  );
  assert.deepEqual(
    suspendEntries.map((entry) => entry.reason).sort(),
    [`Matrix one ${suffix}`, `Matrix permanent ${suffix}`].sort(),
    'the audit entries keep the exact reasons',
  );
  assert.ok(
    targetAudit.every((entry) => entry.actorName !== null),
    'each audit entry names the operator',
  );
  const auditText = JSON.stringify(audit.data);
  assert.equal(auditText.includes(botToken), false, 'the audit log never contains a bot token');
  assert.equal(
    auditText.includes(target.token),
    false,
    'the audit log never contains a session token',
  );
  assert.equal(
    auditText.includes(target.password),
    false,
    'the audit log never contains a password',
  );
  assert.equal(
    (audit.data?.entries ?? []).some(
      (entry) => entry.targetId === ownerId && entry.reason === 'self suspend check',
    ),
    false,
    'a refused self suspension writes no audit entry',
  );
  assert.equal(
    (audit.data?.entries ?? []).some((entry) => entry.targetId === botOwner.id),
    false,
    'a refused bot suspension writes no audit entry',
  );

}
