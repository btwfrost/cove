// Live checking of voice events on operator safety actions: a server takedown
// must tell the other members that the server is gone and clear the call, and
// a suspension must close the member's socket and tell the room they left.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch } from '../helpers.mjs';

function waitForClose(ws, ms = 4000) {
  return new Promise((resolve) => {
    if (ws.readyState === 3) {
      resolve(1000);
      return;
    }
    const timer = setTimeout(() => resolve(0), ms);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

export async function runOperatorVoiceChecks(ctx) {
  const { base, db, owner, ownerId, memberId, guild, socketFor, password } = ctx;
  let member = ctx.member;

  /* ------------------------------ live events on server takedown */
  const takeGuildResult = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: member,
    body: { name: 'Voice Takedown Test' },
  });
  assert.ok(
    [200, 201].includes(takeGuildResult.status),
    `take down guild setup: ${JSON.stringify(takeGuildResult.data)}`,
  );
  const takeGuild = takeGuildResult.data.guild;
  let invite = takeGuild.inviteCode;
  if (!invite) {
    const settings = await apiFetch(base, `/api/guilds/${takeGuild.id}/settings`, { cookie: member });
    invite = settings.data?.invites?.[0]?.code;
  }
  assert.ok(invite, 'the temporary server has an invite');
  const joined = await apiFetch(base, `/api/invites/${invite}`, { method: 'POST', cookie: owner });
  assert.equal(joined.status, 200, `operator joins temporary server: ${JSON.stringify(joined.data)}`);
  const takeVoiceResult = await apiFetch(base, `/api/guilds/${takeGuild.id}/channels`, {
    method: 'POST',
    cookie: member,
    body: { name: 'Take Voice', type: 'voice' },
  });
  assert.equal(takeVoiceResult.status, 201, JSON.stringify(takeVoiceResult.data));
  const takeVoice = takeVoiceResult.data.channel;

  const ownerSocket = await socketFor(owner);
  const memberSocket = await socketFor(member);
  try {
    memberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: takeVoice.id }));
    await memberSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === takeVoice.id,
    );
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: takeVoice.id }));
    await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === takeVoice.id,
    );
    await memberSocket.next(
      (data) =>
        data.type === 'voice:join' &&
        data.channelId === takeVoice.id &&
        data.userId === ownerId,
    );

    const removed = await apiFetch(base, `/api/admin/servers/${takeGuild.id}/delete`, {
      method: 'POST',
      cookie: owner,
      body: { reason: 'Live voice event check' },
    });
    assert.equal(removed.status, 200, `take down server: ${JSON.stringify(removed.data)}`);

    const memberLeft = await memberSocket.next(
      (data) =>
        data.type === 'voice:leave' &&
        data.channelId === takeVoice.id &&
        data.userId === memberId,
    );
    assert.equal(memberLeft.channelId, takeVoice.id, 'the member hears that they left the call');
    const memberSawOwner = await memberSocket.next(
      (data) =>
        data.type === 'voice:leave' &&
        data.channelId === takeVoice.id &&
        data.userId === ownerId,
    );
    assert.equal(memberSawOwner.userId, ownerId, 'the member hears that the operator left the call');
    const ownerSawMember = await ownerSocket.next(
      (data) =>
        data.type === 'voice:leave' &&
        data.channelId === takeVoice.id &&
        data.userId === memberId,
    );
    assert.equal(ownerSawMember.userId, memberId, 'the operator hears that the member left the call');
    const ownerSawSelf = await ownerSocket.next(
      (data) =>
        data.type === 'voice:leave' &&
        data.channelId === takeVoice.id &&
        data.userId === ownerId,
    );
    assert.equal(ownerSawSelf.userId, ownerId, 'the operator hears that they left the call');
    const deleteEvent = await memberSocket.next(
      (data) => data.type === 'guild:delete' && data.guildId === takeGuild.id,
    );
    assert.equal(deleteEvent.guildId, takeGuild.id, 'the member hears that the server is gone');
    await ownerSocket.next(
      (data) => data.type === 'guild:delete' && data.guildId === takeGuild.id,
    );
    const staleInvite = await apiFetch(base, `/api/invites/${invite}`, { cookie: member });
    assert.equal(staleInvite.status, 404, 'the old invite is gone after a server takedown');
    const staleJoin = await apiFetch(base, `/api/invites/${invite}`, {
      method: 'POST',
      cookie: member,
    });
    assert.equal(staleJoin.status, 404, 'the old invite cannot be used after a server takedown');
  } finally {
    ownerSocket.ws.close();
    memberSocket.ws.close();
  }

  /* ------------------------------ DM call ends when a suspended user leaves */
  await db.run(
    `INSERT INTO friendships (id, requester_id, addressee_id, status, created_at)
     SELECT $1, $2, $3, 'accepted', $4
      WHERE NOT EXISTS (
        SELECT 1 FROM friendships
         WHERE (requester_id = $2 AND addressee_id = $3)
            OR (requester_id = $3 AND addressee_id = $2))`,
    [crypto.randomUUID(), ownerId, memberId, Date.now()],
  );
  const dmResult = await apiFetch(base, '/api/dms', {
    method: 'POST',
    cookie: owner,
    body: { userId: memberId },
  });
  assert.equal(dmResult.status, 201, `open DM for voice check: ${JSON.stringify(dmResult.data)}`);
  const dmId = dmResult.data.dm.id;
  const dmRoom = `dm:${dmId}`;
  const dmOwnerSocket = await socketFor(owner);
  const dmMemberSocket = await socketFor(member);
  try {
    dmMemberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: dmRoom }));
    await dmMemberSocket.next((data) => data.type === 'voice:joined' && data.channelId === dmRoom);

    const dmClosed = waitForClose(dmMemberSocket.ws);
    const dmSuspended = await apiFetch(base, `/api/admin/users/${memberId}/suspend`, {
      method: 'POST',
      cookie: owner,
      body: { reason: 'Live voice event check', durationHours: 1 },
    });
    assert.equal(dmSuspended.status, 200, `suspend in DM call: ${JSON.stringify(dmSuspended.data)}`);
    await dmOwnerSocket.next(
      (data) =>
        data.type === 'voice:leave' && data.channelId === dmRoom && data.userId === memberId,
    );
    const callEnded = await dmOwnerSocket.next(
      (data) => data.type === 'dm:call-end' && data.dmId === dmId,
    );
    assert.equal(callEnded.dmId, dmId, 'the empty DM call ends for the other person');
    assert.equal(await dmClosed, 4401, 'the suspended account socket closes');
    const dmCleared = await apiFetch(base, `/api/admin/users/${memberId}/unsuspend`, {
      method: 'POST',
      cookie: owner,
    });
    assert.equal(dmCleared.status, 200, `clear suspension: ${JSON.stringify(dmCleared.data)}`);
  } finally {
    dmOwnerSocket.ws.close();
    dmMemberSocket.ws.close();
  }
  const relogin = await apiFetch(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'feature_member', password },
  });
  assert.equal(relogin.status, 200, `member signs in after the DM check: ${JSON.stringify(relogin.data)}`);
  assert.ok(relogin.cookie, 'the login sets a fresh cookie');
  member = relogin.cookie;

  /* ------------------------------ live events on account suspension */
  const voiceResult = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: owner,
    body: { name: 'Safety Voice', type: 'voice' },
  });
  assert.equal(voiceResult.status, 201, JSON.stringify(voiceResult.data));
  const voice = voiceResult.data.channel;

  const ownerVoice = await socketFor(owner);
  const memberVoice = await socketFor(member);
  try {
    memberVoice.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
    await memberVoice.next((data) => data.type === 'voice:joined' && data.channelId === voice.id);
    ownerVoice.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
    await ownerVoice.next((data) => data.type === 'voice:joined' && data.channelId === voice.id);
    await memberVoice.next(
      (data) =>
        data.type === 'voice:join' && data.channelId === voice.id && data.userId === ownerId,
    );

    const closed = waitForClose(memberVoice.ws);
    const suspended = await apiFetch(base, `/api/admin/users/${memberId}/suspend`, {
      method: 'POST',
      cookie: owner,
      body: { reason: 'Live voice event check', durationHours: 1 },
    });
    assert.equal(suspended.status, 200, `suspend user: ${JSON.stringify(suspended.data)}`);

    const left = await ownerVoice.next(
      (data) =>
        data.type === 'voice:leave' &&
        data.channelId === voice.id &&
        data.userId === memberId,
    );
    assert.equal(left.userId, memberId, 'the other person hears the suspended user leave');
    const closeCode = await closed;
    assert.equal(closeCode, 4401, 'the suspended account socket closes');

    const cleared = await apiFetch(base, `/api/admin/users/${memberId}/unsuspend`, {
      method: 'POST',
      cookie: owner,
    });
    assert.equal(cleared.status, 200, `clear suspension: ${JSON.stringify(cleared.data)}`);
  } finally {
    ownerVoice.ws.close();
    memberVoice.ws.close();
  }
}
