/**
 * Smoke checks for reports, invites, membership roles and ownership transfer.
 */
export async function runReportsAndRoles(ctx) {
  const {
    check,
    Client,
    waitForEvent,
    alice,
    bob,
    reg,
    regBob,
    carol,
    textChannel,
    guild,
  } = ctx;

  /* --------------------------------------------------------------- reports */

  const reportedMessage = await bob.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'report me',
  });
  check('a message to report is posted', reportedMessage.status === 201);

  const reportMessage = await alice.request('POST', '/reports', {
    reason: 'spam',
    messageId: reportedMessage.data.message.id,
    note: '  repeated adverts  ',
  });
  check('a message can be reported', reportMessage.status === 201, JSON.stringify(reportMessage.data));

  const reportUser = await alice.request('POST', '/reports', {
    reason: 'harassment',
    userId: regBob.data.user.id,
  });
  check('a person can be reported', reportUser.status === 201, JSON.stringify(reportUser.data));

  const badReason = await alice.request('POST', '/reports', {
    reason: 'because',
    userId: regBob.data.user.id,
  });
  check('an unknown reason is refused', badReason.status === 400);

  const selfReport = await alice.request('POST', '/reports', {
    reason: 'spam',
    userId: reg.data.user.id,
  });
  check('reporting yourself is refused', selfReport.status === 400);

  const duplicate = await alice.request('POST', '/reports', {
    reason: 'harassment',
    userId: regBob.data.user.id,
  });
  check('the same report twice collapses', duplicate.status === 200, JSON.stringify(duplicate.data));

  const mineReports = await alice.request('GET', '/reports/mine');
  check(
    'my reports list two entries with a status',
    mineReports.data.reports?.length === 2 &&
      mineReports.data.reports.every((entry) => entry.status === 'received'),
    JSON.stringify(mineReports.data),
  );
  check(
    'a report does not include the reported person',
    !JSON.stringify(mineReports.data).includes(regBob.data.user.id),
  );

  const stillThere = await alice.request('GET', `/channels/${textChannel.id}/messages`);
  check(
    'a reported message stays readable',
    stillThere.data.messages?.some((message) => message.content === 'report me'),
  );

  let lastReport = null;
  for (let i = 0; i < 6; i += 1) {
    lastReport = await carol.request('POST', '/reports', {
      reason: 'spam',
      userId: reg.data.user.id,
    });
  }
  check('report spam is rate limited', lastReport?.status === 429, JSON.stringify(lastReport?.data));

  /* -------------------------------------------------------- roles and kicks */

  const dave = new Client('dave');
  await dave.request('POST', '/auth/register', {
    username: 'dave',
    displayName: 'Dave',
    password: 'cove-test-123',
    turnstileToken: 'good-token',
  });
  const daveJoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check('a third person joins with the invite', daveJoin.status === 200, JSON.stringify(daveJoin.data));
  const daveId = daveJoin.data.guild?.members?.find((member) => member.username === 'dave')?.id;
  const bobId = regBob.data.user.id;
  const aliceId = reg.data.user.id;

  const memberChannel = await dave.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'nope',
    type: 'text',
  });
  check('a member cannot create a channel', memberChannel.status === 403);

  const promote = await alice.request('PATCH', `/guilds/${guild.id}/members/${bobId}`, {
    role: 'admin',
  });
  check(
    'the owner can make a member an admin',
    promote.status === 200 && promote.data.member?.role === 'admin',
    JSON.stringify(promote.data),
  );
  // Bob may already hold a join or leave event. Match the role payload itself.
  const roleEvent = await waitForEvent(
    bob,
    'guild:members',
    (event) => event.roleChange === true && event.userId === bobId,
  );
  check('a role change is pushed to the guild', Boolean(roleEvent));
  check(
    'a role change names the member and the reason',
    roleEvent?.roleChange === true && roleEvent?.userId === bobId,
    JSON.stringify(roleEvent),
  );

  const adminChannel = await bob.request('POST', `/guilds/${guild.id}/channels`, {
    name: 'admin news',
    type: 'text',
  });
  check('an admin can create a channel', adminChannel.status === 201, JSON.stringify(adminChannel.data));

  const adminPromote = await bob.request('PATCH', `/guilds/${guild.id}/members/${daveId}`, {
    role: 'admin',
  });
  check('an admin cannot change roles', adminPromote.status === 403);

  const adminTransfer = await bob.request('POST', `/guilds/${guild.id}/transfer`, { userId: bobId });
  check('an admin cannot take ownership', adminTransfer.status === 403);

  const kickMember = await bob.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('an admin can remove a member', kickMember.status === 200, JSON.stringify(kickMember.data));
  const daveBoot = await dave.request('GET', '/bootstrap');
  check(
    'a removed member no longer sees the server',
    !(daveBoot.data.guilds ?? []).some((entry) => entry.id === guild.id),
  );

  bob.events = bob.events.filter((event) => event.type !== 'guild:members');
  const rejoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check(
    'the same invite still works after a kick',
    rejoin.status === 200 && rejoin.data.guild?.id === guild.id,
    JSON.stringify(rejoin.data),
  );
  const joinEvent = await bob.wait('guild:members');
  check(
    'a join is not treated as a role change',
    Boolean(joinEvent) && joinEvent.roleChange !== true,
    JSON.stringify(joinEvent),
  );

  const promoteDave = await alice.request('PATCH', `/guilds/${guild.id}/members/${daveId}`, {
    role: 'admin',
  });
  check('the owner can make a second admin', promoteDave.status === 200);
  const peerKick = await bob.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('an admin cannot remove another admin', peerKick.status === 403);
  const ownerKick = await alice.request('DELETE', `/guilds/${guild.id}/members/${daveId}`);
  check('the owner can remove an admin', ownerKick.status === 200);

  const wrongRole = await alice.request('PATCH', `/guilds/${guild.id}/members/${bobId}`, {
    role: 'god',
  });
  check('an unknown role is refused', wrongRole.status === 400);
  const selfRole = await alice.request('PATCH', `/guilds/${guild.id}/members/${aliceId}`, {
    role: 'member',
  });
  check('the owner cannot change their own role', selfRole.status === 400, JSON.stringify(selfRole.data));

  const transfer = await alice.request('POST', `/guilds/${guild.id}/transfer`, { userId: bobId });
  check('ownership can be handed over', transfer.status === 200, JSON.stringify(transfer.data));
  const afterTransfer = await alice.request('GET', '/bootstrap');
  const moved = afterTransfer.data.guilds.find((entry) => entry.id === guild.id);
  check(
    'the old owner becomes an admin and the guild changes hands',
    moved?.role === 'admin' && moved?.ownerId === bobId,
    JSON.stringify({ role: moved?.role, ownerId: moved?.ownerId }),
  );
  const bobBoot = await bob.request('GET', '/bootstrap');
  check(
    'the new owner sees the owner role',
    bobBoot.data.guilds.find((entry) => entry.id === guild.id)?.role === 'owner',
  );

  const kickOwner = await alice.request('DELETE', `/guilds/${guild.id}/members/${bobId}`);
  check('the owner cannot be kicked', kickOwner.status === 400, JSON.stringify(kickOwner.data));

  const back = await bob.request('POST', `/guilds/${guild.id}/transfer`, { userId: aliceId });
  check('ownership can be handed back', back.status === 200);

  ctx.dave = dave;
  ctx.daveId = daveId;
  ctx.bobId = bobId;
  ctx.aliceId = aliceId;
}
