// Live voice checks for normal server moderation: kick, ban, timeout, server
// leave and voice channel deletion must clear seats and tell every client.
// Also checks multiple devices, reconnect, room capacity and the join race.
import assert from 'node:assert/strict';
import { apiFetch, createUserWithSession, probeSocket, sleep } from '../helpers.mjs';

const BASE_PASSWORD = 'cove-test-123';

async function makeUser(ctx, label) {
  const user = await createUserWithSession(
    ctx.db,
    ctx.hashPassword(ctx.password ?? BASE_PASSWORD),
    `vm_${label}`,
    Date.now(),
  );
  return { ...user, password: ctx.password ?? BASE_PASSWORD };
}

async function makeGuild(ctx, label) {
  const made = await apiFetch(ctx.base, '/api/guilds', {
    method: 'POST',
    cookie: ctx.owner,
    body: { name: `Voice check ${label} ${Date.now().toString(36)}` },
  });
  assert.equal(made.status, 201, `make guild: ${JSON.stringify(made.data)}`);
  const guild = made.data.guild;
  let invite = guild.inviteCode;
  if (!invite) {
    const settings = await apiFetch(ctx.base, `/api/guilds/${guild.id}/settings`, {
      cookie: ctx.owner,
    });
    invite = settings.data?.invites?.[0]?.code;
  }
  assert.ok(invite, 'the check guild has an invite');
  const voiceResult = await apiFetch(ctx.base, `/api/guilds/${guild.id}/channels`, {
    method: 'POST',
    cookie: ctx.owner,
    body: { name: `Voice ${label}`, type: 'voice' },
  });
  assert.equal(voiceResult.status, 201, `make voice channel: ${JSON.stringify(voiceResult.data)}`);
  return { guild, invite, voice: voiceResult.data.channel };
}

async function joinGuild(ctx, invite, user) {
  const joined = await apiFetch(ctx.base, `/api/invites/${invite}`, {
    method: 'POST',
    cookie: user.cookie,
  });
  assert.equal(joined.status, 200, `join guild: ${JSON.stringify(joined.data)}`);
}

async function joinVoice(socket, channelId) {
  socket.ws.send(JSON.stringify({ type: 'voice:join', channelId }));
  const joined = await socket.next(
    (data) => data.type === 'voice:joined' && data.channelId === channelId,
  );
  assert.equal(joined.channelId, channelId);
}

async function expectNo(socket, match, ms = 600) {
  try {
    await socket.next(match, ms);
    return false;
  } catch {
    return true;
  }
}

function readyFrame(socket) {
  return socket.events.find((event) => event.type === 'ready');
}

function roomEntries(socket, channelId, userId) {
  const ready = readyFrame(socket);
  return (ready?.voice ?? []).filter(
    (entry) => entry.channelId === channelId && (!userId || entry.userId === userId),
  );
}

export async function runModerationVoiceChecks(ctx) {
  const { base, owner, ownerId, socketFor } = ctx;
  const space = await makeGuild(ctx, 'moderation');
  const { guild, invite, voice } = space;

  /* --------------------------------------------------------------- kick */
  {
    const target = await makeUser(ctx, 'kick');
    await joinGuild(ctx, invite, target);
    const ownerSocket = await socketFor(owner);
    const targetSocket = await socketFor(target.cookie);
    try {
      await joinVoice(targetSocket, voice.id);
      await joinVoice(ownerSocket, voice.id);
      await targetSocket.next(
        (data) =>
          data.type === 'voice:join' && data.channelId === voice.id && data.userId === ownerId,
      );
      await ownerSocket.next(
        (data) =>
          data.type === 'voice:join' && data.channelId === voice.id && data.userId === target.id,
      );
      ownerSocket.clear();
      targetSocket.clear();

      const kicked = await apiFetch(base, `/api/guilds/${guild.id}/members/${target.id}`, {
        method: 'DELETE',
        cookie: owner,
      });
      assert.equal(kicked.status, 200, `kick: ${JSON.stringify(kicked.data)}`);
      const leaveMatch = (data) =>
        data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id;
      await ownerSocket.next(leaveMatch);
      await targetSocket.next(leaveMatch);
      const removed = await targetSocket.next(
        (data) => data.type === 'guild:removed' && data.guildId === guild.id,
      );
      assert.equal(removed.guildId, guild.id, 'the kicked person hears the server removal');

      targetSocket.clear();
      targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
      assert.equal(
        await expectNo(
          targetSocket,
          (data) => data.type === 'voice:joined' && data.channelId === voice.id,
        ),
        true,
        'a kicked person cannot rejoin the server voice room',
      );
      const boot = await apiFetch(base, '/api/bootstrap', { cookie: target.cookie });
      assert.ok(
        !(boot.data?.guilds ?? []).some((entry) => entry.id === guild.id),
        'the kicked account loses the server',
      );
      const probe = await socketFor(owner);
      try {
        assert.equal(
          roomEntries(probe, voice.id, target.id).length,
          0,
          'the server room has no ghost seat for the kicked person',
        );
      } finally {
        probe.ws.close();
      }
    } finally {
      ownerSocket.ws.close();
      targetSocket.ws.close();
    }
  }

  /* ---------------------------------------------------------------- ban */
  {
    const target = await makeUser(ctx, 'ban');
    await joinGuild(ctx, invite, target);
    const ownerSocket = await socketFor(owner);
    const targetSocket = await socketFor(target.cookie);
    try {
      await joinVoice(targetSocket, voice.id);
      ownerSocket.clear();
      targetSocket.clear();
      const banned = await apiFetch(base, `/api/guilds/${guild.id}/bans/${target.id}`, {
        method: 'PUT',
        cookie: owner,
        body: { reason: 'Ban voice check' },
      });
      assert.equal(banned.status, 200, `ban: ${JSON.stringify(banned.data)}`);
      const leaveMatch = (data) =>
        data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id;
      await ownerSocket.next(leaveMatch);
      await targetSocket.next(leaveMatch);
      await targetSocket.next(
        (data) => data.type === 'guild:removed' && data.guildId === guild.id,
      );
      const rejoin = await apiFetch(base, `/api/invites/${invite}`, {
        method: 'POST',
        cookie: target.cookie,
      });
      assert.equal(rejoin.status, 403, 'a banned person cannot use the invite again');
      const bans = await apiFetch(base, `/api/guilds/${guild.id}/bans`, { cookie: owner });
      assert.ok(
        (bans.data?.bans ?? []).some(
          (entry) => entry.userId === target.id && entry.reason === 'Ban voice check',
        ),
        'the ban list keeps the reason',
      );
      targetSocket.clear();
      targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
      assert.equal(
        await expectNo(
          targetSocket,
          (data) => data.type === 'voice:joined' && data.channelId === voice.id,
        ),
        true,
        'a banned person cannot rejoin the voice room',
      );
      const probe = await socketFor(owner);
      try {
        assert.equal(roomEntries(probe, voice.id, target.id).length, 0);
      } finally {
        probe.ws.close();
      }
    } finally {
      ownerSocket.ws.close();
      targetSocket.ws.close();
    }
  }

  /* ------------------------------------------------------------ timeout */
  {
    const target = await makeUser(ctx, 'timeout');
    await joinGuild(ctx, invite, target);
    const ownerSocket = await socketFor(owner);
    const targetSocket = await socketFor(target.cookie);
    try {
      await joinVoice(targetSocket, voice.id);
      ownerSocket.clear();
      targetSocket.clear();
      const timedOut = await apiFetch(
        base,
        `/api/guilds/${guild.id}/members/${target.id}/timeout`,
        {
          method: 'PATCH',
          cookie: owner,
          body: { minutes: 60, reason: 'Voice timeout check' },
        },
      );
      assert.equal(timedOut.status, 200, `timeout: ${JSON.stringify(timedOut.data)}`);
      const leaveMatch = (data) =>
        data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id;
      await ownerSocket.next(leaveMatch);
      await targetSocket.next(leaveMatch);
      targetSocket.clear();
      targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
      const blocked = await targetSocket.next(
        (data) => data.type === 'voice:error' && /timed out/i.test(String(data.message)),
      );
      assert.match(String(blocked.message), /timed out/i);
      await apiFetch(base, `/api/guilds/${guild.id}/members/${target.id}/timeout`, {
        method: 'PATCH',
        cookie: owner,
        body: { minutes: 0, reason: '' },
      });
      targetSocket.clear();
      await joinVoice(targetSocket, voice.id);
      targetSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: voice.id }));
    } finally {
      ownerSocket.ws.close();
      targetSocket.ws.close();
    }
  }

  /* ------------------------------------------------------ leave server */
  {
    const target = await makeUser(ctx, 'leave');
    await joinGuild(ctx, invite, target);
    const ownerSocket = await socketFor(owner);
    const targetSocket = await socketFor(target.cookie);
    try {
      await joinVoice(targetSocket, voice.id);
      ownerSocket.clear();
      targetSocket.clear();
      const left = await apiFetch(base, `/api/guilds/${guild.id}/leave`, {
        method: 'POST',
        cookie: target.cookie,
      });
      assert.equal(left.status, 200, `leave server: ${JSON.stringify(left.data)}`);
      const leaveMatch = (data) =>
        data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id;
      await ownerSocket.next(leaveMatch);
      await targetSocket.next(leaveMatch);
      await targetSocket.next(
        (data) => data.type === 'guild:removed' && data.guildId === guild.id,
      );
      targetSocket.clear();
      targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
      assert.equal(
        await expectNo(
          targetSocket,
          (data) => data.type === 'voice:joined' && data.channelId === voice.id,
        ),
        true,
        'a person who left the server cannot rejoin its voice room',
      );
    } finally {
      ownerSocket.ws.close();
      targetSocket.ws.close();
    }
  }

  /* ------------------------------------------------------ channel delete */
  {
    const target = await makeUser(ctx, 'channel');
    await joinGuild(ctx, invite, target);
    const extraResult = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
      method: 'POST',
      cookie: owner,
      body: { name: 'Delete voice check', type: 'voice' },
    });
    assert.equal(extraResult.status, 201, JSON.stringify(extraResult.data));
    const extra = extraResult.data.channel;
    const ownerSocket = await socketFor(owner);
    const targetSocket = await socketFor(target.cookie);
    try {
      await joinVoice(targetSocket, extra.id);
      await joinVoice(ownerSocket, extra.id);
      await ownerSocket.next(
        (data) =>
          data.type === 'voice:join' && data.channelId === extra.id && data.userId === target.id,
      );
      await targetSocket.next(
        (data) =>
          data.type === 'voice:join' && data.channelId === extra.id && data.userId === ownerId,
      );
      ownerSocket.clear();
      targetSocket.clear();
      const deleted = await apiFetch(base, `/api/channels/${extra.id}`, {
        method: 'DELETE',
        cookie: owner,
      });
      assert.equal(deleted.status, 200, `delete channel: ${JSON.stringify(deleted.data)}`);
      const memberLeave = (data) =>
        data.type === 'voice:leave' && data.channelId === extra.id && data.userId === target.id;
      await ownerSocket.next(memberLeave);
      await targetSocket.next(memberLeave);
      await ownerSocket.next(
        (data) => data.type === 'channel:delete' && data.channelId === extra.id,
      );
      await targetSocket.next(
        (data) => data.type === 'channel:delete' && data.channelId === extra.id,
      );
      targetSocket.clear();
      targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: extra.id }));
      assert.equal(
        await expectNo(
          targetSocket,
          (data) => data.type === 'voice:joined' && data.channelId === extra.id,
        ),
        true,
        'a deleted voice channel cannot be joined',
      );
      const probe = await socketFor(owner);
      try {
        assert.equal(
          roomEntries(probe, extra.id).length,
          0,
          'deleting a voice channel clears its server room',
        );
      } finally {
        probe.ws.close();
      }
    } finally {
      ownerSocket.ws.close();
      targetSocket.ws.close();
    }
  }

  /* ---------------------------------------- multiple devices + reconnect */
  {
    const target = await makeUser(ctx, 'devices');
    await joinGuild(ctx, invite, target);
    const ownerSocket = await socketFor(owner);
    const socketOne = await socketFor(target.cookie);
    const socketTwo = await socketFor(target.cookie);
    try {
      await joinVoice(socketOne, voice.id);
      ownerSocket.clear();
      const closedOne = socketOne.closed;
      const closedTwo = socketTwo.closed;
      const suspended = await apiFetch(base, `/api/admin/users/${target.id}/suspend`, {
        method: 'POST',
        cookie: owner,
        body: { reason: 'Multi device voice check', durationHours: 1 },
      });
      assert.equal(suspended.status, 200, `suspend devices: ${JSON.stringify(suspended.data)}`);
      assert.equal(await closedOne, 4401, 'the first device socket closes on suspension');
      assert.equal(await closedTwo, 4401, 'the second device socket closes on suspension');
      await ownerSocket.next(
        (data) =>
          data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id,
      );
      await sleep(250);
      const leaves = ownerSocket.events.filter(
        (data) =>
          data.type === 'voice:leave' &&
          data.channelId === voice.id &&
          data.userId === target.id,
      );
      assert.equal(leaves.length, 1, 'multiple devices send one voice leave event');

      const oldProbe = await probeSocket(base, target.cookie);
      assert.equal(oldProbe.ready, false, 'the old session cannot open a new socket');
      assert.equal(oldProbe.code, 4401, 'the old session socket is refused');
      const blockedLogin = await apiFetch(base, '/api/auth/login', {
        method: 'POST',
        body: { username: target.username, password: target.password },
      });
      assert.equal(blockedLogin.status, 403, 'a suspended account cannot sign in');
      assert.match(String(blockedLogin.data?.error), /suspended/i);

      const cleared = await apiFetch(base, `/api/admin/users/${target.id}/unsuspend`, {
        method: 'POST',
        cookie: owner,
      });
      assert.equal(cleared.status, 200, `unsuspend devices: ${JSON.stringify(cleared.data)}`);
      const login = await apiFetch(base, '/api/auth/login', {
        method: 'POST',
        body: { username: target.username, password: target.password },
      });
      assert.equal(login.status, 200, `login after unsuspend: ${JSON.stringify(login.data)}`);
      const fresh = await socketFor(login.cookie);
      try {
        await joinVoice(fresh, voice.id);
      } finally {
        fresh.ws.close();
      }
    } finally {
      ownerSocket.ws.close();
      socketOne.ws.close();
      socketTwo.ws.close();
    }
  }

  /* ------------------------------------------------------ room cap + race */
  {
    const capResult = await apiFetch(base, `/api/guilds/${guild.id}/channels`, {
      method: 'POST',
      cookie: owner,
      body: { name: 'Cap voice check', type: 'voice' },
    });
    assert.equal(capResult.status, 201, JSON.stringify(capResult.data));
    const capChannel = capResult.data.channel;
    const users = [];
    for (let index = 0; index < 10; index += 1) {
      const user = await makeUser(ctx, `cap${index}`);
      await joinGuild(ctx, invite, user);
      users.push(user);
    }
    const sockets = [];
    const ownerSocket = await socketFor(owner);
    try {
      for (let index = 0; index < 8; index += 1) {
        const socket = await socketFor(users[index].cookie);
        sockets.push(socket);
        await joinVoice(socket, capChannel.id);
      }
      const ninthSocket = await socketFor(users[8].cookie);
      sockets.push(ninthSocket);
      ninthSocket.clear();
      ninthSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: capChannel.id }));
      const full = await ninthSocket.next(
        (data) => data.type === 'voice:error' && /full/i.test(String(data.message)),
      );
      assert.match(String(full.message), /full/i, 'the ninth person is refused');
      assert.equal(
        ninthSocket.events.some(
          (data) => data.type === 'voice:joined' && data.channelId === capChannel.id,
        ),
        false,
        'the ninth person does not get a seat',
      );

      // One seat leaves, then two people join at the same time for it.
      sockets[7].ws.send(JSON.stringify({ type: 'voice:leave', channelId: capChannel.id }));
      await ownerSocket.next(
        (data) =>
          data.type === 'voice:leave' &&
          data.channelId === capChannel.id &&
          data.userId === users[7].id,
      );
      const tenthSocket = await socketFor(users[9].cookie);
      sockets.push(tenthSocket);
      ninthSocket.clear();
      tenthSocket.clear();
      ownerSocket.clear();
      const outcome = (socket) =>
        socket
          .next(
            (data) =>
              (data.type === 'voice:joined' && data.channelId === capChannel.id) ||
              (data.type === 'voice:error' && /full/i.test(String(data.message))),
            5000,
          )
          .then((data) => data.type);
      ninthSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: capChannel.id }));
      tenthSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: capChannel.id }));
      const results = await Promise.all([outcome(ninthSocket), outcome(tenthSocket)]);
      assert.equal(
        results.filter((type) => type === 'voice:joined').length,
        1,
        'one of two simultaneous joins gets the open seat',
      );
      assert.equal(
        results.filter((type) => type === 'voice:error').length,
        1,
        'the other simultaneous join is told the room is full',
      );
      const probe = await socketFor(owner);
      try {
        assert.equal(
          roomEntries(probe, capChannel.id).length,
          8,
          'the room holds exactly eight people after the race',
        );
      } finally {
        probe.ws.close();
      }
    } finally {
      ownerSocket.ws.close();
      for (const socket of sockets) socket.ws.close();
    }
  }

  await apiFetch(base, `/api/guilds/${guild.id}`, { method: 'DELETE', cookie: owner }).catch(
    () => undefined,
  );
}
