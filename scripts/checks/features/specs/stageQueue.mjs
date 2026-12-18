// Feature checks for the ordered stage speaker queue.
import assert from 'node:assert/strict';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runStageQueueChecks(ctx) {
  const { base, owner, ownerId, password, hashPassword } = ctx;
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const second = await createUserWithSession(ctx.db, hashPassword(password), 'queue_second');
  const third = await createUserWithSession(ctx.db, hashPassword(password), 'queue_third');
  const made = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Queue Lab', iconColor: '#5865f2' },
  });
  assert.equal(made.status, 201, `create queue guild: ${JSON.stringify(made.data)}`);
  const guild = made.data.guild;
  let invite = guild.inviteCode;
  if (!invite) {
    const madeInvite = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    invite = madeInvite.data.invite.code;
  }
  for (const user of [second, third]) {
    const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: user.cookie });
    assert.equal(joined.status, 200, `listener joins: ${JSON.stringify(joined.data)}`);
  }
  const stageRes = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Queue Hall', type: 'stage' },
  });
  assert.equal(stageRes.status, 201, `make stage: ${JSON.stringify(stageRes.data)}`);
  const stage = stageRes.data.channel;

  const ownerSocket = await ctx.socketFor(owner);
  const secondSocket = await ctx.socketFor(second.cookie);
  const thirdSocket = await ctx.socketFor(third.cookie);
  try {
    for (const socket of [ownerSocket, secondSocket, thirdSocket]) socket.clear();
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: stage.id }));
    const ownerJoined = await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === stage.id,
    );
    assert.equal(ownerJoined.stageRole, 'speaker');

    secondSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: stage.id }));
    const secondJoined = await secondSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === stage.id,
    );
    assert.equal(secondJoined.stageRole, 'listener');
    assert.equal(
      secondJoined.seats.find((seat) => seat.userId === ownerId)?.handRaisedAt ?? null,
      null,
      'seats start with no queue time',
    );

    thirdSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: stage.id }));
    await thirdSocket.next((data) => data.type === 'voice:joined' && data.channelId === stage.id);

    // First listener raises a hand, then the second one.
    ownerSocket.clear();
    secondSocket.clear();
    thirdSocket.clear();
    secondSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'hand', raise: true }),
    );
    const firstRaised = await ownerSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.channelId === stage.id &&
        data.userId === second.id &&
        data.handRaised === true,
    );
    assert.ok(Number.isFinite(firstRaised.handRaisedAt), 'the first hand gets a queue time');
    const firstSelf = await secondSocket.next(
      (data) => data.type === 'voice:stage' && data.userId === second.id && data.handRaised === true,
    );
    assert.equal(firstSelf.handRaisedAt, firstRaised.handRaisedAt, 'the listener sees the same time');

    await new Promise((resolve) => setTimeout(resolve, 25));
    thirdSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'hand', raise: true }),
    );
    const secondRaised = await ownerSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.channelId === stage.id &&
        data.userId === third.id &&
        data.handRaised === true,
    );
    assert.ok(
      secondRaised.handRaisedAt > firstRaised.handRaisedAt,
      'a later hand gets a later queue time, so the queue order is stable',
    );

    // Raising again keeps the original place in line.
    thirdSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'hand', raise: true }),
    );
    const repeated = await ownerSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.userId === third.id &&
        data.handRaisedAt === secondRaised.handRaisedAt,
    );
    assert.equal(repeated.handRaisedAt, secondRaised.handRaisedAt, 'the queue place does not change');

    // Move the first listener to the stage; the queue event clears their time.
    ownerSocket.clear();
    thirdSocket.clear();
    ownerSocket.ws.send(
      JSON.stringify({
        type: 'voice:stage',
        channelId: stage.id,
        action: 'invite',
        targetId: second.id,
      }),
    );
    const promoted = await thirdSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.userId === second.id &&
        data.stageRole === 'speaker',
    );
    assert.equal(promoted.handRaised, false);
    assert.equal(promoted.handRaisedAt, null, 'promotion leaves the speaker queue');
    const promotedSelf = await secondSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.userId === second.id &&
        data.stageRole === 'speaker',
    );
    assert.equal(promotedSelf.handRaisedAt, null);

    // Lowering a hand clears the queue time too.
    ownerSocket.clear();
    thirdSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'hand', raise: false }),
    );
    const lowered = await ownerSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.userId === third.id &&
        typeof data.handRaised === 'boolean' &&
        data.handRaised === false,
    );
    assert.equal(lowered.handRaisedAt, null, 'lowering a hand leaves the queue');
  } finally {
    secondSocket.ws.close();
    thirdSocket.ws.close();
  }

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
