// Feature checks for role order, hoist switches and reaction roles.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch } from '../helpers.mjs';

export async function runRoleAndReactionChecks(ctx) {
  const { base, owner, member, memberId, guild, general } = ctx;

  const roleResult = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Test Role', color: '#ff7a8a', permissions: [] },
  });
  assert.ok([200, 201].includes(roleResult.status), `create role: ${JSON.stringify(roleResult.data)}`);
  const role = roleResult.data.role;

  // The owner sets the member-list order. A short list is refused, and the
  // saved order comes back highest first.
  const rolesBefore = await apiFetch(base, `/api/guilds/${guild.id}/roles`, { cookie: owner });
  const madeRoles = (rows) =>
    rows.filter((entry) => !['owner', 'admin', 'member'].includes(entry.id));
  const wantedOrder = madeRoles(rolesBefore.data.roles).map((entry) => entry.id).reverse();
  assert.ok(wantedOrder.length >= 2, 'the order test needs two made roles');
  const shortOrder = await apiFetch(base, `/api/guilds/${guild.id}/roles/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: wantedOrder.slice(1) },
  });
  assert.equal(shortOrder.status, 400, 'a short role order is refused');
  const savedOrder = await apiFetch(base, `/api/guilds/${guild.id}/roles/order`, {
    method: 'PUT',
    cookie: owner,
    body: { ids: wantedOrder },
  });
  assert.equal(savedOrder.status, 200, `save role order: ${JSON.stringify(savedOrder.data)}`);
  const rolesAfter = await apiFetch(base, `/api/guilds/${guild.id}/roles`, { cookie: owner });
  assert.deepEqual(
    madeRoles(rolesAfter.data.roles).map((entry) => entry.id),
    wantedOrder,
    'the list shows the saved role order',
  );

  // "Show separately" is saved per role. A new role is compact by default.
  const shownRole = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Shown Role', color: '#7c9cff', permissions: [], hoist: true },
  });
  assert.equal(shownRole.status, 201, `shown role: ${JSON.stringify(shownRole.data)}`);
  assert.equal(shownRole.data.role.hoist, true, 'the switch is saved when the role is made');
  const quietRole = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Quiet Role', color: '#9aa4b2', permissions: [] },
  });
  assert.equal(quietRole.status, 201);
  assert.equal(quietRole.data.role.hoist, false, 'a role without the switch makes no group');
  const switchedOff = await apiFetch(
    base,
    `/api/guilds/${guild.id}/roles/${shownRole.data.role.id}`,
    { method: 'PATCH', cookie: owner, body: { hoist: false } },
  );
  assert.equal(switchedOff.status, 200, `switch off: ${JSON.stringify(switchedOff.data)}`);
  assert.equal(switchedOff.data.role.hoist, false, 'the switch can be turned off');

  const parent = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'React for Test Role', id: crypto.randomUUID() },
  });
  assert.ok([200, 201].includes(parent.status), `post: ${JSON.stringify(parent.data)}`);
  const target = parent.data.message;
  ctx.target = target;

  const configured = await apiFetch(base, `/api/messages/${target.id}/reaction-roles`, {
    method: 'PUT',
    cookie: owner,
    body: { emoji: '✅', roleId: role.id },
  });
  assert.equal(configured.status, 200, `configure: ${JSON.stringify(configured.data)}`);

  const listed = await apiFetch(base, `/api/channels/${general.id}/reaction-roles`, {
    cookie: member,
  });
  assert.equal(listed.data.roles.length, 1);
  assert.equal(listed.data.roles[0].roleName, 'Test Role');

  const reacted = await apiFetch(base, `/api/messages/${target.id}/reactions`, {
    method: 'POST',
    cookie: member,
    body: { emoji: '✅' },
  });
  assert.equal(reacted.status, 200, `react: ${JSON.stringify(reacted.data)}`);
  assert.equal(reacted.data.role?.name, 'Test Role');
  assert.equal(reacted.data.granted, true);

  let boot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  let guildNow = boot.data.guilds.find((entry) => entry.id === guild.id);
  assert.ok(
    guildNow.members.find((entry) => entry.id === memberId)?.roleIds.includes(role.id),
    'the reaction granted the role',
  );

  const unreacted = await apiFetch(base, `/api/messages/${target.id}/reactions`, {
    method: 'POST',
    cookie: member,
    body: { emoji: '✅' },
  });
  assert.equal(unreacted.data.granted, false);
  boot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  guildNow = boot.data.guilds.find((entry) => entry.id === guild.id);
  assert.ok(
    !guildNow.members.find((entry) => entry.id === memberId)?.roleIds.includes(role.id),
    'removing the reaction takes the role back',
  );
}
