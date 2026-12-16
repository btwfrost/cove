/**
 * Smoke checks for made roles, access cache behavior and name policy rules.
 */
import { bitsFromNames } from '../../server/perms.mjs';

export async function runRolesAndAccess(ctx) {
  const {
    base,
    check,
    Client,
    alice,
    bob,
    dave,
    daveId,
    bobId,
    guild,
    textChannel,
    botId,
    rotated,
    testUrl,
  } = ctx;

  /* ---------------------------------------------------------- made roles */

  const roleList = await dave.request('GET', `/guilds/${guild.id}/roles`);
  check(
    'members can read the role list',
    roleList.status === 200 &&
      Array.isArray(roleList.data.roles) &&
      roleList.data.roles.some((role) => role.id === 'owner') &&
      roleList.data.roles.some((role) => role.id === 'admin'),
    JSON.stringify(roleList.data),
  );

  const adminMadeRole = await bob.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Helper',
    permissions: ['manageChannels'],
  });
  check('an admin cannot make a role', adminMadeRole.status === 403, JSON.stringify(adminMadeRole.data));

  const madeRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Helper',
    color: '#7c9cff',
    permissions: ['manageChannels'],
  });
  check(
    'the owner makes a role',
    madeRole.status === 201 && madeRole.data.role?.name === 'Helper',
    JSON.stringify(madeRole.data),
  );
  const roleId = madeRole.data.role?.id;

  const botRole = await alice.request('PUT', `/guilds/${guild.id}/members/${botId}/roles`, {
    roleIds: [roleId],
  });
  check('a bot cannot be given a made role', botRole.status === 400, JSON.stringify(botRole.data));

  const badPermission = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Bad',
    permissions: ['fly'],
  });
  check('an unknown permission is refused', badPermission.status === 400, JSON.stringify(badPermission.data));

  const takeoverRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Sneaky',
    permissions: ['manageGuild'],
  });
  check('a made role cannot manage the server', takeoverRole.status === 400, JSON.stringify(takeoverRole.data));

  const kickerRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'Kicker',
    permissions: ['kickMembers'],
  });
  check('a made role cannot kick', kickerRole.status === 400, JSON.stringify(kickerRole.data));

  const beforeRole = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'before-role',
    type: 'text',
  });
  check('a plain member cannot create a channel', beforeRole.status === 403, `${beforeRole.status}`);

  const assigned = await alice.request('PUT', `/guilds/${guild.id}/members/${daveId}/roles`, {
    roleIds: [roleId],
  });
  check(
    'the owner gives the made role',
    assigned.status === 200 && (assigned.data.roleIds ?? []).includes(roleId),
    JSON.stringify(assigned.data),
  );

  // A made role changes one person's write access. The socket event must name
  // that person, or every client would recheck every channel. Drop only old
  // membership events, so a message event waiting here is not lost.
  alice.events = alice.events.filter((event) => event.type !== 'guild:members');
  const giveBobRole = await alice.request('PUT', `/guilds/${guild.id}/members/${bobId}/roles`, {
    roleIds: [roleId],
  });
  const giveEvent = await alice.wait('guild:members');
  check(
    'a made role event names the member',
    giveBobRole.status === 200 &&
      giveEvent?.roleChange === true &&
      giveEvent?.userId === bobId,
    JSON.stringify(giveEvent),
  );
  alice.events = alice.events.filter((event) => event.type !== 'guild:members');
  const takeBobRole = await alice.request('PUT', `/guilds/${guild.id}/members/${bobId}/roles`, {
    roleIds: [],
  });
  const takeEvent = await alice.wait('guild:members');
  check(
    'a removed made role also names the member',
    takeBobRole.status === 200 &&
      takeEvent?.roleChange === true &&
      takeEvent?.userId === bobId,
    JSON.stringify(takeEvent),
  );

  const rolesAfterAssign = await alice.request('GET', `/guilds/${guild.id}/roles`);
  const assignedRole = (rolesAfterAssign.data.roles ?? []).find((role) => role.id === roleId);
  check(
    'the role shows the person who has it',
    assignedRole?.memberCount === 1,
    JSON.stringify(assignedRole),
  );

  const afterRole = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'after-role',
    type: 'text',
  });
  check('the made role allows a channel', afterRole.status === 201, JSON.stringify(afterRole.data));

  const daveRoleBoot = await dave.request('GET', '/bootstrap');
  const daveGuild = daveRoleBoot.data.guilds?.find((entry) => entry.id === guild.id);
  check(
    'bootstrap carries the roles and the member role ids',
    Array.isArray(daveGuild?.roles) &&
      (daveGuild?.members ?? []).find((member) => member.id === daveId)?.roleIds?.includes(roleId),
    JSON.stringify({
      daveId,
      roles: daveGuild?.roles?.length,
      holders: (daveGuild?.members ?? []).filter((member) => (member.roleIds ?? []).length > 0),
      members: (daveGuild?.members ?? []).map((member) => ({ name: member.username, roleIds: member.roleIds, permissions: member.permissions })),
    }),
  );

  const crossRole = await alice.request('PUT', `/guilds/${guild.id}/members/${daveId}/roles`, {
    roleIds: ['00000000-0000-4000-8000-000000000000'],
  });
  check('a role from another server is refused', crossRole.status === 400, JSON.stringify(crossRole.data));

  const removedRole = await alice.request('DELETE', `/guilds/${guild.id}/roles/${roleId}`);
  check('the owner deletes the role', removedRole.status === 200, JSON.stringify(removedRole.data));
  const afterDelete = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'after-delete',
    type: 'text',
  });
  check('the power is gone with the role', afterDelete.status === 403, `${afterDelete.status}`);

  for (let index = 0; index < 20; index += 1) {
    await alice.request('POST', `/guilds/${guild.id}/roles`, {
      name: `Extra ${index}`,
      permissions: [],
    });
  }
  const tooMany = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'One too many',
    permissions: [],
  });
  check('a server stops at 20 made roles', tooMany.status === 400, JSON.stringify(tooMany.data));

  /* ------------------------------------- access cache and chat writes */

  // Chat messages use the same router as role and member changes. A blanket
  // cache clear after every write therefore ran after every message and made
  // the next read rebuild the access of the whole server. These checks lock
  // both halves of the rule: chat keeps the cache, an access change drops it.
  const cacheRoom = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'cache-room',
    type: 'text',
  });
  const cacheRoomId = cacheRoom.data.channel?.id;
  check(
    'the owner makes a room to test the access cache',
    cacheRoom.status === 201 && Boolean(cacheRoomId),
    JSON.stringify(cacheRoom.data),
  );

  async function fastestRead(client, channelId, tries = 3) {
    let best = Number.POSITIVE_INFINITY;
    let status = 0;
    for (let index = 0; index < tries; index += 1) {
      const started = Date.now();
      const answer = await client.request('GET', `/channels/${channelId}/messages`);
      const ms = Date.now() - started;
      status = answer.status;
      if (ms < best) best = ms;
    }
    return { ms: best, status };
  }

  const firstRead = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('a member reads the new room', firstRead.status === 200, `${firstRead.status}`);

  const chatProbe = await dave.request('POST', `/channels/${cacheRoomId}/messages`, {
    content: 'cache probe',
  });
  check('a member writes in the room', chatProbe.status === 201, `${chatProbe.status}`);

  const warmRead = await fastestRead(dave, cacheRoomId);
  check('a member reads the room after a message', warmRead.status === 200, `${warmRead.status}`);

  // Deterministic half: a change made behind the API cannot be seen while the
  // cache is warm. If a chat write cleared the cache, the next read would go
  // cold, see the row below and return 404.
  const { default: pgModule } = await import('pg');
  const directSsl = /127.0.0.1|localhost/.test(String(process.env.DATABASE_URL))
    ? false
    : { rejectUnauthorized: false };
  const direct = new pgModule.Client({ connectionString: testUrl, ssl: directSsl });
  await direct.connect();
  await direct.query(
    `INSERT INTO channel_overrides (channel_id, role_id, allow, deny)
     VALUES ($1, 'member', 0, $2)
     ON CONFLICT (channel_id, role_id) DO UPDATE SET deny = $2`,
    [cacheRoomId, bitsFromNames(['viewChannel'])],
  );
  const hiddenBehindCache = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a warm answer survives an out-of-band row',
    hiddenBehindCache.status === 200,
    `${hiddenBehindCache.status}`,
  );

  await dave.request('POST', `/channels/${cacheRoomId}/messages`, { content: 'second probe' });
  const stillWarm = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a chat write does not drop the cache on the next read',
    stillWarm.status === 200,
    `${stillWarm.status}`,
  );

  const denyView = await alice.request('PUT', `/channels/${cacheRoomId}/permissions`, {
    roleId: 'member',
    allow: [],
    deny: ['viewChannel'],
  });
  check('the owner denies seeing the room', denyView.status === 200, `${denyView.status}`);

  const hiddenAtOnce = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a deny applies to the very next read',
    hiddenAtOnce.status === 404,
    `${hiddenAtOnce.status}`,
  );
  const sendDenied = await dave.request('POST', `/channels/${cacheRoomId}/messages`, {
    content: 'should not land',
  });
  check(
    'a deny applies to the very next message',
    sendDenied.status === 404,
    `${sendDenied.status}`,
  );

  await alice.request('PUT', `/channels/${cacheRoomId}/permissions`, {
    roleId: 'member',
    allow: [],
    deny: [],
  });
  const openAgain = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('removing the deny opens the room at once', openAgain.status === 200, `${openAgain.status}`);

  // A kick is a membership change. A failure after the row is gone must not
  // leave the removed member with a cached allow.
  await direct.query('DELETE FROM channel_overrides WHERE channel_id = $1', [cacheRoomId]);
  await direct.end();
  const beforeKick = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('the member can read the room before the kick', beforeKick.status === 200, `${beforeKick.status}`);

  const kicked = await alice.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('the owner kicks the member', kicked.status === 200, `${kicked.status}`);

  const hiddenAfterKick = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check(
    'a kick removes access on the very next read',
    hiddenAfterKick.status === 404,
    `${hiddenAfterKick.status}`,
  );

  const rejoined = await dave.request('POST', `/invites/${rotated.data.code}`);
  check('the member joins again with the live code', rejoined.status === 200, `${rejoined.status}`);
  const backAgain = await dave.request('GET', `/channels/${cacheRoomId}/messages`);
  check('joining again restores access at once', backAgain.status === 200, `${backAgain.status}`);

  /* ---------------------------------------------------------- name rules */

  const policy = await fetch(`${base}/api/names/policy`);
  const policyBody = await policy.json();
  check(
    'the name policy is published',
    policyBody.usernameMin === 3 && policyBody.usernameMax === 20 && policyBody.displayMax === 32,
    JSON.stringify(policyBody),
  );

  const shortName = new Client('shortname');
  const shortReg = await shortName.request('POST', '/auth/register', {
    username: 'ab',
    displayName: 'Two',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a 2-character username is refused', shortReg.status === 400, JSON.stringify(shortReg.data));

  const adminName = new Client('adminname');
  const adminReg = await adminName.request('POST', '/auth/register', {
    username: 'Admin',
    displayName: 'The Admin',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a reserved username is refused', adminReg.status === 400, JSON.stringify(adminReg.data));

  const hateName = new Client('hatename');
  const hateReg = await hateName.request('POST', '/auth/register', {
    username: 'n4zi_fan',
    displayName: 'Fan',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a blocked username is refused', hateReg.status === 400, JSON.stringify(hateReg.data));

  const cleanName = new Client('cleanuser');
  const cleanReg = await cleanName.request('POST', '/auth/register', {
    username: 'carol_2',
    displayName: 'Carol Two',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  check('a clean name still registers', cleanReg.status === 201, JSON.stringify(cleanReg.data));

  const rudeDisplay = await alice.request('PATCH', '/me', { displayName: 'f.u.c.k' });
  check('a blocked display name is refused', rudeDisplay.status === 400, JSON.stringify(rudeDisplay.data));

  const rudeGuild = await alice.request('POST', '/guilds', { name: 'Support' });
  check('a reserved server name is refused', rudeGuild.status === 400, JSON.stringify(rudeGuild.data));

  const rudeChannel = await alice.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'cp',
    type: 'text',
  });
  check('a blocked channel name is refused', rudeChannel.status === 400, JSON.stringify(rudeChannel.data));

  const rudeRole = await alice.request('POST', `/guilds/${guild.id}/roles`, {
    name: 'moderator',
    permissions: [],
  });
  check('a reserved role name is refused', rudeRole.status === 400, JSON.stringify(rudeRole.data));

  const stillWorks = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'still here after a refused rename',
  });
  check(
    'a refused rename does not block the account',
    stillWorks.status === 201,
    JSON.stringify(stillWorks.data),
  );
}
