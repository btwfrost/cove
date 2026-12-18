// Feature checks for stage channels: speakers, listeners, raised hands and
// moderator stage controls.
import assert from 'node:assert/strict';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runStageChecks(ctx) {
  const { base, owner, ownerId, password, hashPassword } = ctx;
  // Earlier steps revoke the shared member session, so sign in a fresh
  // plain member for this throwaway database.
  const freshMember = await createUserWithSession(ctx.db, hashPassword(password), 'stage_member');
  const member = freshMember.cookie;
  const memberId = freshMember.id;
  // The shared owner account already holds several test servers from
  // earlier steps, so lift its plan for this throwaway database.
  await ctx.db.run("UPDATE users SET plan = 'pro' WHERE id = $1", [ownerId]);
  const created = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Stage Lab', iconColor: '#5865f2' },
  });
  assert.equal(created.status, 201, `create stage guild: ${JSON.stringify(created.data)}`);
  const guild = created.data.guild;
  const text = guild.channels.find((channel) => channel.name === 'general');
  assert.ok(text, 'the stage server has a text channel');
  let invite = guild.inviteCode;
  if (!invite) {
    const made = await apiFetch(base, `/api/guilds/${guild.id}/invites`, {
      method: 'POST',
      cookie: owner,
      body: { maxUses: 10 },
    });
    invite = made.data.invite.code;
  }
  const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: member });
  assert.equal(joined.status, 200, `member joins stage server: ${JSON.stringify(joined.data)}`);

  const stageRes = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Town Hall', type: 'stage' },
  });
  assert.equal(stageRes.status, 201, `create stage: ${JSON.stringify(stageRes.data)}`);
  const stage = stageRes.data.channel;
  assert.equal(stage.type, 'stage');

  const badName = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'admin', type: 'stage' },
  });
  assert.equal(badName.status, 400, 'stage names follow the voice room rules');
  const memberCreate = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: member,
    body: { name: 'nope', type: 'stage' },
  });
  assert.equal(memberCreate.status, 403, 'plain members cannot make a stage');

  const boot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(
    boot.data.guilds.find((entry) => entry.id === guild.id).channels.find((c) => c.id === stage.id)
      ?.type,
    'stage',
    'a stage channel travels in the guild payload',
  );

  const ownerSocket = await ctx.socketFor(owner);
  const memberSocket = await ctx.socketFor(member);
  try {
    memberSocket.clear();
    memberSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: text.id, action: 'hand', raise: true }),
    );
    const wrongChannel = await memberSocket.next((data) => data.type === 'voice:stage-error');
    assert.match(wrongChannel.message, /stage channel/i);

    // The first person in an empty stage speaks.
    ownerSocket.clear();
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: stage.id }));
    const ownerJoined = await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === stage.id,
    );
    assert.equal(ownerJoined.stageRole, 'speaker', 'the first joiner speaks');

    // The next person joins as a listener and sees who is speaking.
    memberSocket.clear();
    memberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: stage.id }));
    const memberJoined = await memberSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === stage.id,
    );
    assert.equal(memberJoined.stageRole, 'listener', 'a later joiner listens');
    assert.equal(
      memberJoined.seats.find((seat) => seat.userId === ownerId)?.stageRole,
      'speaker',
      'a late joiner sees the speakers',
    );
    const joinSeen = await ownerSocket.next(
      (data) =>
        data.type === 'voice:join' && data.userId === memberId && data.channelId === stage.id,
    );
    assert.equal(joinSeen.stageRole, 'listener');
    assert.equal(joinSeen.muted, true, 'a stage listener joins muted');

    // A listener cannot unmute from a modified client.
    ownerSocket.clear();
    memberSocket.ws.send(JSON.stringify({ type: 'voice:state', channelId: stage.id, muted: false }));
    const stillMuted = await ownerSocket.next(
      (data) =>
        data.type === 'voice:state' && data.userId === memberId && data.channelId === stage.id,
    );
    assert.equal(stillMuted.muted, true, 'the server keeps a listener muted');

    // Raising a hand is visible to the room.
    memberSocket.clear();
    ownerSocket.clear();
    memberSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'hand', raise: true }),
    );
    const handSeen = await ownerSocket.next(
      (data) =>
        data.type === 'voice:stage' && data.userId === memberId && data.channelId === stage.id,
    );
    assert.equal(handSeen.handRaised, true, 'the room sees a raised hand');
    const handMine = await memberSocket.next(
      (data) =>
        data.type === 'voice:stage' && data.userId === memberId && data.handRaised === true,
    );
    assert.ok(handMine, 'the listener sees their own raised hand');

    // A plain listener cannot move people.
    memberSocket.clear();
    memberSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'invite', targetId: ownerId }),
    );
    const refusedInvite = await memberSocket.next((data) => data.type === 'voice:stage-error');
    assert.match(refusedInvite.message, /Only moderators/);
    memberSocket.ws.send(
      JSON.stringify({
        type: 'voice:stage',
        channelId: stage.id,
        action: 'audience',
        targetId: ownerId,
      }),
    );
    const refusedMove = await memberSocket.next((data) => data.type === 'voice:stage-error');
    assert.match(refusedMove.message, /Only moderators/);

    // The moderator invites the listener to speak.
    ownerSocket.clear();
    memberSocket.clear();
    ownerSocket.ws.send(
      JSON.stringify({
        type: 'voice:stage',
        channelId: stage.id,
        action: 'invite',
        targetId: memberId,
      }),
    );
    const promoted = await memberSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.userId === memberId &&
        data.channelId === stage.id &&
        data.stageRole === 'speaker',
    );
    assert.equal(promoted.handRaised, false, 'promotion clears the raised hand');

    // A speaker cannot raise a hand.
    memberSocket.clear();
    memberSocket.ws.send(
      JSON.stringify({ type: 'voice:stage', channelId: stage.id, action: 'hand', raise: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(
      !memberSocket.events.some(
        (event) => event.type === 'voice:stage' && event.handRaised === true,
      ),
      'only listeners raise hands',
    );

    // A speaker can unmute.
    ownerSocket.clear();
    memberSocket.ws.send(JSON.stringify({ type: 'voice:state', channelId: stage.id, muted: false }));
    const unmuted = await ownerSocket.next(
      (data) =>
        data.type === 'voice:state' && data.userId === memberId && data.channelId === stage.id,
    );
    assert.equal(unmuted.muted, false, 'a speaker can unmute');

    // The moderator moves the speaker back to the audience.
    memberSocket.clear();
    ownerSocket.ws.send(
      JSON.stringify({
        type: 'voice:stage',
        channelId: stage.id,
        action: 'audience',
        targetId: memberId,
      }),
    );
    const demoted = await memberSocket.next(
      (data) =>
        data.type === 'voice:stage' &&
        data.userId === memberId &&
        data.channelId === stage.id &&
        data.stageRole === 'listener',
    );
    assert.equal(demoted.muted, true, 'moving to the audience mutes the mic');

    // Deleting the stage sends everyone in it back out.
    ownerSocket.clear();
    memberSocket.clear();
    const removed = await apiFetch(base, `/api/channels/${stage.id}`, {
      method: 'DELETE',
      cookie: owner,
    });
    assert.equal(removed.status, 200, `delete stage: ${JSON.stringify(removed.data)}`);
    const ownerLeft = await ownerSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === stage.id,
    );
    assert.equal(ownerLeft.userId, ownerId);
  } finally {
    ownerSocket.ws.close();
    memberSocket.ws.close();
  }

  // A renamed stage still keeps its type.
  const second = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Q&A', type: 'stage' },
  });
  assert.equal(second.status, 201);
  const renamed = await apiFetch(base, `/api/channels/${second.data.channel.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { name: 'Ask Me Anything', topic: 'Open questions' },
  });
  assert.equal(renamed.status, 200, `rename stage: ${JSON.stringify(renamed.data)}`);
  assert.equal(renamed.data.channel.type, 'stage');
  assert.equal(renamed.data.channel.name, 'Ask Me Anything');

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner });
}
