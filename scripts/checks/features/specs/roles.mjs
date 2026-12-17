// Feature checks for role order, hoist switches and reaction roles.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runRoleAndReactionChecks(ctx) {
  const { base, db, hashPassword, password, owner, member, memberId, guild, general } = ctx;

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

  // Manage Messages and Pin Messages are made-role powers, like Discord. A
  // channel override can still deny them for one channel.
  const modRoleResult = await apiFetch(base, `/api/guilds/${guild.id}/roles`, {
    method: 'POST',
    cookie: owner,
    body: {
      name: 'Message Mod',
      color: '#ffb86b',
      permissions: ['manageMessages', 'pinMessages'],
    },
  });
  assert.equal(modRoleResult.status, 201, `message mod role: ${JSON.stringify(modRoleResult.data)}`);
  const modRoleId = modRoleResult.data.role.id;
  assert.deepEqual(
    modRoleResult.data.role.permissions.sort(),
    ['manageMessages', 'pinMessages'],
    'the role keeps both message powers',
  );
  const ownerPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Moderation target', id: crypto.randomUUID() },
  });
  assert.equal(ownerPost.status, 201, `moderation target: ${JSON.stringify(ownerPost.data)}`);
  const targetMessage = ownerPost.data.message;
  const deniedDelete = await apiFetch(base, `/api/messages/${targetMessage.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(deniedDelete.status, 403, 'a member cannot delete another person’s message');
  const deniedPin = await apiFetch(base, `/api/messages/${targetMessage.id}/pin`, {
    method: 'PUT',
    cookie: member,
  });
  assert.equal(deniedPin.status, 403, 'a member cannot pin a message');
  const assignedMod = await apiFetch(base, `/api/guilds/${guild.id}/members/${memberId}/roles`, {
    method: 'PUT',
    cookie: owner,
    body: { roleIds: [modRoleId] },
  });
  assert.equal(assignedMod.status, 200, `assign message mod: ${JSON.stringify(assignedMod.data)}`);
  const pinned = await apiFetch(base, `/api/messages/${targetMessage.id}/pin`, {
    method: 'PUT',
    cookie: member,
  });
  assert.equal(pinned.status, 200, `pin with role: ${JSON.stringify(pinned.data)}`);
  const denyMod = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: modRoleId, allow: [], deny: ['manageMessages', 'pinMessages'] },
  });
  assert.equal(denyMod.status, 200, `deny message mod: ${JSON.stringify(denyMod.data)}`);
  const deniedUnpin = await apiFetch(base, `/api/messages/${targetMessage.id}/pin`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(deniedUnpin.status, 403, 'a channel override can deny unpinning');
  const deniedDeleteByOverride = await apiFetch(base, `/api/messages/${targetMessage.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(deniedDeleteByOverride.status, 403, 'a channel override can deny deleting');
  const clearMod = await apiFetch(base, `/api/channels/${general.id}/permissions`, {
    method: 'PUT',
    cookie: owner,
    body: { roleId: modRoleId, allow: [], deny: [] },
  });
  assert.equal(clearMod.status, 200, `clear message mod override: ${JSON.stringify(clearMod.data)}`);
  const unpinned = await apiFetch(base, `/api/messages/${targetMessage.id}/pin`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(unpinned.status, 200, `unpin with role: ${JSON.stringify(unpinned.data)}`);
  const deniedOwnerDelete = await apiFetch(base, `/api/messages/${targetMessage.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(deniedOwnerDelete.status, 403, 'a made role cannot delete an owner message');

  // A made role with Manage Messages can delete a plain member's message, but
  // not when the server requires two-factor and the moderator has not set it up.
  const targetUser = await createUserWithSession(db, hashPassword(password), 'mod_target');
  let modInvite = guild.inviteCode;
  if (!modInvite) {
    const settings = await apiFetch(base, `/api/guilds/${guild.id}/settings`, { cookie: owner });
    modInvite = settings.data.invites?.[0]?.code;
  }
  assert.ok(modInvite, 'the server has an invite for the moderation target');
  const targetJoined = await apiFetch(base, `/api/invites/${modInvite}`, {
    method: 'POST',
    cookie: targetUser.cookie,
  });
  assert.equal(targetJoined.status, 200, `moderation target joined: ${JSON.stringify(targetJoined.data)}`);
  await db.run('UPDATE guild_members SET joined_at = $1 WHERE guild_id = $2 AND user_id = $3', [
    Date.now() - 20 * 60_000,
    guild.id,
    targetUser.id,
  ]);
  const targetPost = await apiFetch(base, `/api/channels/${general.id}/messages`, {
    method: 'POST',
    cookie: targetUser.cookie,
    body: { content: 'Plain member target', id: crypto.randomUUID() },
  });
  assert.equal(targetPost.status, 201, `plain member target: ${JSON.stringify(targetPost.data)}`);
  const plainMessage = targetPost.data.message;
  const twoFactorOn = await apiFetch(base, `/api/guilds/${guild.id}/admin-2fa`, {
    method: 'PATCH',
    cookie: owner,
    body: { require: true },
  });
  assert.equal(twoFactorOn.status, 200, `turn on admin 2FA: ${JSON.stringify(twoFactorOn.data)}`);
  const blockedByTwoFactor = await apiFetch(base, `/api/messages/${plainMessage.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(
    blockedByTwoFactor.status,
    403,
    'manage messages needs two-factor when the server requires it',
  );
  const twoFactorOff = await apiFetch(base, `/api/guilds/${guild.id}/admin-2fa`, {
    method: 'PATCH',
    cookie: owner,
    body: { require: false },
  });
  assert.equal(twoFactorOff.status, 200, `turn off admin 2FA: ${JSON.stringify(twoFactorOff.data)}`);
  const deleted = await apiFetch(base, `/api/messages/${plainMessage.id}`, {
    method: 'DELETE',
    cookie: member,
  });
  assert.equal(deleted.status, 200, `delete with role: ${JSON.stringify(deleted.data)}`);
  const clearedMod = await apiFetch(base, `/api/guilds/${guild.id}/members/${memberId}/roles`, {
    method: 'PUT',
    cookie: owner,
    body: { roleIds: [] },
  });
  assert.equal(clearedMod.status, 200, 'the message role is taken back');
}
