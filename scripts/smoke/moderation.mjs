/**
 * Smoke checks for timeouts, bans, audit log entries and helper bots.
 */
export async function runModeration(ctx) {
  const {
    base,
    check,
    waitForEvent,
    alice,
    bob,
    dave,
    guild,
    textChannel,
    voiceChannel,
    bobId,
    aliceId,
  } = ctx;

  /* ------------------------------------------------------- moderation tools */

  const daveAgain = await dave.request('POST', `/invites/${guild.inviteCode}`);
  const daveAgainId = daveAgain.data.guild?.members?.find((member) => member.username === 'dave')?.id;
  check('a member returns for the moderation tests', daveAgain.status === 200 && Boolean(daveAgainId));

  const modMessage = await alice.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'moderation target',
    id: 'smoke-moderation-1',
  });
  const timed = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${daveAgainId}/timeout`,
    { minutes: 60, reason: 'smoke timeout' },
  );
  check(
    'the owner can time a member out',
    timed.status === 200 && Number(timed.data.timeoutUntil) > Date.now(),
    JSON.stringify(timed.data),
  );
  const daveTimedBoot = await dave.request('GET', '/bootstrap');
  const daveTimed = daveTimedBoot.data.guilds
    ?.find((entry) => entry.id === guild.id)
    ?.members?.find((member) => member.id === daveAgainId);
  check(
    'the timeout is shown on the member',
    Number(daveTimed?.timeoutUntil) > Date.now(),
    JSON.stringify(daveTimed?.timeoutUntil),
  );
  const timedPost = await dave.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'should not post',
  });
  check('a timed-out member cannot post', timedPost.status === 403, JSON.stringify(timedPost.data));
  const timedRead = await dave.request('GET', `/channels/${textChannel.id}/messages`);
  check('a timed-out member can still read', timedRead.status === 200);
  const timedReact = await dave.request('POST', `/messages/${modMessage.data.message.id}/reactions`, {
    emoji: '👍',
  });
  check('a timed-out member cannot react', timedReact.status === 403);
  const timedTyping = await dave.request('POST', `/channels/${textChannel.id}/typing`);
  check('a timed-out member cannot type', timedTyping.status === 403);

  const daveSocket = await dave.connect();
  await new Promise((resolve) => setTimeout(resolve, 200));
  daveSocket.send(JSON.stringify({ type: 'typing', channelId: textChannel.id }));
  const socketTyping = await waitForEvent(
    alice,
    'typing',
    (event) => event.userId === daveAgainId,
    700,
  );
  check('a timed-out member cannot type on the socket', !socketTyping);
  daveSocket.close();

  const timedLeave = await dave.request('POST', `/guilds/${guild.id}/leave`, {});
  check('a timed-out member can leave', timedLeave.status === 200);
  const timedRejoin = await dave.request('POST', `/invites/${guild.inviteCode}`, {});
  check('a timed-out member can join again', timedRejoin.status === 200);
  const afterRejoinBoot = await dave.request('GET', '/bootstrap');
  const afterRejoinMember = afterRejoinBoot.data.guilds
    ?.find((entry) => entry.id === guild.id)
    ?.members?.find((member) => member.id === daveAgainId);
  check(
    'the timeout survives leaving and rejoining',
    Number(afterRejoinMember?.timeoutUntil) > Date.now(),
    JSON.stringify(afterRejoinMember?.timeoutUntil),
  );
  const afterRejoinPost = await dave.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'still timed out after rejoin',
  });
  check('a rejoined member is still timed out', afterRejoinPost.status === 403);

  const selfTimeout = await bob.request(
    'PATCH',
    `/guilds/${guild.id}/members/${bobId}/timeout`,
    { minutes: 60 },
  );
  check('a moderator cannot time themselves out', selfTimeout.status === 400);
  const ownerTimeout = await bob.request(
    'PATCH',
    `/guilds/${guild.id}/members/${aliceId}/timeout`,
    { minutes: 60 },
  );
  check('an admin cannot time the owner out', ownerTimeout.status === 400);

  const botMade = await bob.request('POST', '/bots', {
    name: 'Smoke helper',
    username: 'smokehelper',
    scopes: ['write'],
  });
  check('an admin can make a bot', botMade.status === 201, JSON.stringify(botMade.data));
  const botId = botMade.data.bot?.id;
  const botToken = botMade.data.token;
  const botAdded = await bob.request('POST', `/bots/${botId}/servers`, { guildId: guild.id });
  check('the bot joins the server', botAdded.status === 200);
  const botProfile = await bob.request('PATCH', `/bots/${botId}`, {
    displayName: 'Smoke helper two',
    bio: 'Runs the smoke checks.',
  });
  check(
    'a bot owner can change the bot name and bio',
    botProfile.status === 200 &&
      botProfile.data.bot?.displayName === 'Smoke helper two' &&
      botProfile.data.bot?.bio === 'Runs the smoke checks.',
    JSON.stringify(botProfile.data),
  );
  const botSelfProfile = await fetch(`${base}/api/bot/me`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ displayName: 'Smoke helper three', bio: 'Changed by its token.' }),
  });
  const botSelfData = await botSelfProfile.json().catch(() => null);
  check(
    'a bot token can change its own display name and bio',
    botSelfProfile.status === 200 &&
      botSelfData?.bot?.displayName === 'Smoke helper three' &&
      botSelfData?.bot?.bio === 'Changed by its token.',
    JSON.stringify(botSelfData),
  );
  const botAdmin = await alice.request('PATCH', `/guilds/${guild.id}/members/${botId}`, {
    role: 'admin',
  });
  check('a bot cannot be made an admin', botAdmin.status === 400, JSON.stringify(botAdmin.data));

  const bobVoice = await bob.connect();
  await bob.wait('ready', 3000);
  bobVoice.send(JSON.stringify({ type: 'voice:join', channelId: voiceChannel.id }));
  const bobInVoice = await bob.wait('voice:joined', 3000);
  check('an admin can join a voice room before a timeout', bobInVoice?.channelId === voiceChannel.id);
  const bobTimed = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${bobId}/timeout`,
    { minutes: 60, reason: 'bot owner timeout' },
  );
  check('the owner can time out an admin', bobTimed.status === 200);
  const bobRemovedFromVoice = await waitForEvent(
    bob,
    'voice:leave',
    (event) => event.channelId === voiceChannel.id && event.userId === bobId,
    3000,
  );
  check(
    'a timeout removes the person from voice',
    Boolean(bobRemovedFromVoice),
    JSON.stringify(bobRemovedFromVoice),
  );
  bobVoice.close();
  const botPost = await fetch(`${base}/api/bot/channels/${textChannel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ content: 'a bot must not bypass a timeout' }),
  });
  check('a timed-out owner cannot post through a bot', botPost.status === 403);
  await botPost.text();
  const bobTimeoutCleared = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${bobId}/timeout`,
    { minutes: 0 },
  );
  check('the admin timeout can be cleared', bobTimeoutCleared.status === 200);

  const timeoutCleared = await alice.request(
    'PATCH',
    `/guilds/${guild.id}/members/${daveAgainId}/timeout`,
    { minutes: 0 },
  );
  check(
    'a timeout can be cleared',
    timeoutCleared.status === 200 && timeoutCleared.data.timeoutUntil === null,
  );
  const afterTimeout = await dave.request('POST', `/channels/${textChannel.id}/messages`, {
    content: 'back after timeout',
  });
  check('a member can post after the timeout ends', afterTimeout.status === 201);

  const banned = await bob.request('PUT', `/guilds/${guild.id}/bans/${daveAgainId}`, {
    reason: 'smoke ban',
  });
  check('an admin can ban a member', banned.status === 200, JSON.stringify(banned.data));
  const daveBannedBoot = await dave.request('GET', '/bootstrap');
  check(
    'a banned person loses the server',
    !(daveBannedBoot.data.guilds ?? []).some((entry) => entry.id === guild.id),
  );
  const bannedRejoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check('a banned person cannot join again', bannedRejoin.status === 403, JSON.stringify(bannedRejoin.data));
  const banList = await alice.request('GET', `/guilds/${guild.id}/bans`);
  check(
    'the ban list names the person and the reason',
    banList.data.bans?.some(
      (entry) => entry.userId === daveAgainId && entry.reason === 'smoke ban',
    ),
    JSON.stringify(banList.data),
  );
  const audit = await bob.request('GET', `/guilds/${guild.id}/audit`);
  const actions = new Set((audit.data.entries ?? []).map((entry) => entry.action));
  check(
    'the audit log records timeout and ban',
    audit.status === 200 && actions.has('timeout') && actions.has('ban'),
    JSON.stringify([...actions]),
  );
  const unban = await alice.request('DELETE', `/guilds/${guild.id}/bans/${daveAgainId}`);
  check('the owner can lift a ban', unban.status === 200);
  const returnJoin = await dave.request('POST', `/invites/${guild.inviteCode}`);
  check('a person can join after the ban is lifted', returnJoin.status === 200);
  const daveMemberAudit = await dave.request('GET', `/guilds/${guild.id}/audit`);
  check('a plain member cannot read the audit log', daveMemberAudit.status === 403);
  const auditAfter = await alice.request('GET', `/guilds/${guild.id}/audit`);
  check(
    'the audit log records the unban',
    (auditAfter.data.entries ?? []).some((entry) => entry.action === 'unban'),
  );

  const badInvite = await bob.request('POST', '/invites/deadbeef');
  check('an unknown invite code is refused', badInvite.status === 404);

  ctx.botId = botId;
  ctx.botToken = botToken;
}
