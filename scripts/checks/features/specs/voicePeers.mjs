// Two real app machines with the peer bus on: voice events, socket closure and
// room eviction must cross between machines for operator and server actions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import {
  apiFetch,
  createSocketFor,
  createUserWithSession,
  freePort,
  probeSocket,
  sleep,
} from '../helpers.mjs';

const BASE_PASSWORD = 'cove-test-123';
const BUS_SECRET = 'peer-check-secret-0123456789abcdef';

async function makeUser(ctx, label) {
  const user = await createUserWithSession(
    ctx.db,
    ctx.hashPassword(ctx.password ?? BASE_PASSWORD),
    `vp_${label}`,
    Date.now(),
  );
  return { ...user, password: ctx.password ?? BASE_PASSWORD };
}

async function startPeer(label, port, base, peerBase) {
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL,
      COVE_PORT: String(port),
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      COVE_PERM_CACHE_MS: '0',
      SITE_ORIGIN: base,
      OPERATOR_USERNAME: 'feature_owner',
      COVE_RING_TIMEOUT_MS: '1500',
      COVE_PEERS: peerBase,
      COVE_BUS_SECRET: BUS_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => {
    logs += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });
  child.on('error', (error) => {
    logs += `spawn error: ${error.message}\n`;
  });
  let ready = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/config`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* still starting */
    }
    await sleep(100);
  }
  if (!ready) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    throw new Error(`peer ${label} did not start:\n${logs.slice(-4000)}`);
  }
  return { label, base, child, logs: () => logs };
}

async function stopPeers(peers) {
  for (const peer of peers) {
    if (!peer?.child || peer.child.exitCode !== null) continue;
    const exited = new Promise((resolve) => peer.child.once('exit', resolve));
    peer.child.kill('SIGTERM');
    await Promise.race([exited, sleep(1500)]);
    if (peer.child.exitCode === null) {
      try {
        peer.child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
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

async function inviteCode(base, cookie, guild) {
  if (guild.inviteCode) return guild.inviteCode;
  const settings = await apiFetch(base, `/api/guilds/${guild.id}/settings`, { cookie });
  return settings.data?.invites?.[0]?.code ?? null;
}

async function joinGuild(base, invite, user) {
  const joined = await apiFetch(base, `/api/invites/${invite}`, {
    method: 'POST',
    cookie: user.cookie,
  });
  assert.equal(joined.status, 200, `peer join guild: ${JSON.stringify(joined.data)}`);
}

async function peerVoiceMembers(base) {
  const response = await fetch(`${base}/internal/voice`, {
    headers: { 'x-cove-bus': BUS_SECRET },
  });
  assert.equal(response.status, 200, 'the peer voice view answers with the bus secret');
  const data = await response.json();
  return data.members ?? [];
}

async function waitFor(check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}

export async function runVoicePeerChecks(ctx) {
  const { base, db, owner, ownerId } = ctx;
  const suffix = crypto.randomBytes(3).toString('hex');
  assert.ok(process.env.DATABASE_URL, 'the peer check needs DATABASE_URL');
  const portA = await freePort();
  const portB = await freePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;
  const peers = [];
  let peerA = null;
  let peerB = null;
  let stage = 'setup';
  try {
    peerA = await startPeer('A', portA, baseA, baseB);
    peers.push(peerA);
    peerB = await startPeer('B', portB, baseB, baseA);
    peers.push(peerB);
    const socketForA = createSocketFor(baseA);
    const socketForB = createSocketFor(baseB);

    /* ------------------------- suspension closes a socket on another machine */
    stage = 'suspend';
    {
      const target = await makeUser(ctx, 'suspend');
      await db.run(
        `INSERT INTO friendships (id, requester_id, addressee_id, status, created_at)
         VALUES ($1, $2, $3, 'accepted', $4)`,
        [crypto.randomUUID(), ownerId, target.id, Date.now()],
      );
      const dm = await apiFetch(baseA, '/api/dms', {
        method: 'POST',
        cookie: owner,
        body: { userId: target.id },
      });
      assert.equal(dm.status, 201, `peer DM: ${JSON.stringify(dm.data)}`);
      const dmId = dm.data.dm.id;
      const room = `dm:${dmId}`;
      const ownerSocket = await socketForA(owner);
      const targetSocket = await socketForB(target.cookie);
      try {
        await joinVoice(targetSocket, room);
        ownerSocket.clear();
        const closed = targetSocket.closed;
        const suspended = await apiFetch(baseA, `/api/admin/users/${target.id}/suspend`, {
          method: 'POST',
          cookie: owner,
          body: { reason: 'Peer suspension check', durationHours: 1 },
        });
        assert.equal(suspended.status, 200, `peer suspend: ${JSON.stringify(suspended.data)}`);
        assert.equal(await closed, 4401, 'the socket on the other machine closes on suspension');
        await ownerSocket.next(
          (data) =>
            data.type === 'voice:leave' && data.channelId === room && data.userId === target.id,
        );
        const ended = await ownerSocket.next(
          (data) => data.type === 'dm:call-end' && data.dmId === dmId,
        );
        assert.equal(ended.dmId, dmId, 'the empty DM call ends across machines');

        const oldProbe = await probeSocket(baseB, target.cookie);
        assert.equal(oldProbe.ready, false, 'the suspended session cannot reconnect');
        assert.equal(oldProbe.code, 4401, 'the suspended session socket is refused on the peer');
        const blockedLogin = await apiFetch(baseA, '/api/auth/login', {
          method: 'POST',
          body: { username: target.username, password: target.password },
        });
        assert.equal(blockedLogin.status, 403, 'a suspended account cannot sign in');
        const cleared = await apiFetch(baseA, `/api/admin/users/${target.id}/unsuspend`, {
          method: 'POST',
          cookie: owner,
        });
        assert.equal(cleared.status, 200, `peer unsuspend: ${JSON.stringify(cleared.data)}`);
        const login = await apiFetch(baseA, '/api/auth/login', {
          method: 'POST',
          body: { username: target.username, password: target.password },
        });
        assert.equal(login.status, 200, `peer login after unsuspend: ${JSON.stringify(login.data)}`);
        const rebound = await probeSocket(baseB, login.cookie);
        assert.equal(rebound.ready, true, 'the account can connect again after unsuspend');
      } finally {
        ownerSocket.ws.close();
        targetSocket.ws.close();
      }
    }

    /* ---------------------------- server takedown clears rooms on both machines */
    stage = 'takedown';
    {
      const target = await makeUser(ctx, 'takedown');
      const made = await apiFetch(baseB, '/api/guilds', {
        method: 'POST',
        cookie: target.cookie,
        body: { name: `Peer Takedown ${suffix}` },
      });
      assert.equal(made.status, 201, `peer takedown guild: ${JSON.stringify(made.data)}`);
      const guild = made.data.guild;
      const invite = await inviteCode(baseB, target.cookie, guild);
      assert.ok(invite, 'the peer takedown guild has an invite');
      const joined = await apiFetch(baseA, `/api/invites/${invite}`, {
        method: 'POST',
        cookie: owner,
      });
      assert.equal(joined.status, 200, `operator joins peer guild: ${JSON.stringify(joined.data)}`);
      const voiceResult = await apiFetch(baseB, `/api/guilds/${guild.id}/channels`, {
        method: 'POST',
        cookie: target.cookie,
        body: { name: 'Peer Takedown Voice', type: 'voice' },
      });
      assert.equal(voiceResult.status, 201, JSON.stringify(voiceResult.data));
      const voice = voiceResult.data.channel;
      const ownerSocket = await socketForA(owner);
      const targetSocket = await socketForB(target.cookie);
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
        const removed = await apiFetch(baseA, `/api/admin/servers/${guild.id}/delete`, {
          method: 'POST',
          cookie: owner,
          body: { reason: 'Peer takedown check' },
        });
        assert.equal(removed.status, 200, `peer takedown: ${JSON.stringify(removed.data)}`);
        await ownerSocket.next(
          (data) => data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id,
        );
        await ownerSocket.next(
          (data) =>
            data.type === 'voice:leave' && data.channelId === voice.id && data.userId === ownerId,
        );
        await targetSocket.next(
          (data) => data.type === 'voice:leave' && data.channelId === voice.id && data.userId === target.id,
        );
        await ownerSocket.next(
          (data) => data.type === 'guild:delete' && data.guildId === guild.id,
        );
        await targetSocket.next(
          (data) => data.type === 'guild:delete' && data.guildId === guild.id,
        );

        const goneOnB = await waitFor(
          async () =>
            !(await peerVoiceMembers(baseB)).some((entry) => entry.channelId === voice.id),
        );
        assert.equal(goneOnB, true, 'the peer machine clears the taken-down voice room');
        const goneOnA = await waitFor(
          async () =>
            !(await peerVoiceMembers(baseA)).some((entry) => entry.channelId === voice.id),
        );
        assert.equal(goneOnA, true, 'the local machine clears the taken-down voice room');

        const boot = await apiFetch(baseA, '/api/bootstrap', { cookie: target.cookie });
        assert.equal(
          (boot.data?.guilds ?? []).some((entry) => entry.id === guild.id),
          false,
          'the taken-down server disappears for its owner',
        );
        const inviteUse = await apiFetch(baseA, `/api/invites/${invite}`, {
          method: 'POST',
          cookie: target.cookie,
        });
        assert.equal(inviteUse.status, 404, 'the old invite no longer works');
        targetSocket.clear();
        targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: voice.id }));
        assert.equal(
          await expectNo(
            targetSocket,
            (data) => data.type === 'voice:joined' && data.channelId === voice.id,
          ),
          true,
          'the taken-down voice room cannot be joined',
        );
      } finally {
        ownerSocket.ws.close();
        targetSocket.ws.close();
      }
    }

    /* ------------------------------- kick and channel delete cross machines */
    stage = 'kick';
    let moderator = null;
    let moderatorGuild = null;
    let moderatorInvite = null;
    {
      moderator = await makeUser(ctx, 'moderator');
      const made = await apiFetch(baseA, '/api/guilds', {
        method: 'POST',
        cookie: moderator.cookie,
        body: { name: `Peer Moderation ${suffix}` },
      });
      assert.equal(made.status, 201, `peer moderation guild: ${JSON.stringify(made.data)}`);
      moderatorGuild = made.data.guild;
      moderatorInvite = await inviteCode(baseA, moderator.cookie, moderatorGuild);
      assert.ok(moderatorInvite, 'the peer moderation guild has an invite');

      /* kick */
      const kickTarget = await makeUser(ctx, 'kick');
      await joinGuild(baseA, moderatorInvite, kickTarget);
      const kickVoiceResult = await apiFetch(baseA, `/api/guilds/${moderatorGuild.id}/channels`, {
        method: 'POST',
        cookie: moderator.cookie,
        body: { name: 'Peer Kick Voice', type: 'voice' },
      });
      assert.equal(kickVoiceResult.status, 201, JSON.stringify(kickVoiceResult.data));
      const kickVoice = kickVoiceResult.data.channel;
      const ownerSocket = await socketForA(moderator.cookie);
      const targetSocket = await socketForB(kickTarget.cookie);
      try {
        await joinVoice(targetSocket, kickVoice.id);
        await joinVoice(ownerSocket, kickVoice.id);
        await targetSocket.next(
          (data) =>
            data.type === 'voice:join' &&
            data.channelId === kickVoice.id &&
            data.userId === moderator.id,
        );
        await ownerSocket.next(
          (data) =>
            data.type === 'voice:join' &&
            data.channelId === kickVoice.id &&
            data.userId === kickTarget.id,
        );
        ownerSocket.clear();
        targetSocket.clear();
        const kicked = await apiFetch(
          baseA,
          `/api/guilds/${moderatorGuild.id}/members/${kickTarget.id}`,
          { method: 'DELETE', cookie: moderator.cookie },
        );
        assert.equal(kicked.status, 200, `peer kick: ${JSON.stringify(kicked.data)}`);
        await ownerSocket.next(
          (data) =>
            data.type === 'voice:leave' &&
            data.channelId === kickVoice.id &&
            data.userId === kickTarget.id,
        );
        await targetSocket.next(
          (data) =>
            data.type === 'voice:leave' &&
            data.channelId === kickVoice.id &&
            data.userId === kickTarget.id,
        );
        await targetSocket.next(
          (data) => data.type === 'guild:removed' && data.guildId === moderatorGuild.id,
        );
        const kickLeave = (data) =>
          data.type === 'voice:leave' &&
          data.channelId === kickVoice.id &&
          data.userId === kickTarget.id;
        await sleep(250);
        assert.equal(
          ownerSocket.events.filter(kickLeave).length,
          1,
          'a peer kick sends voice:leave once to the moderator',
        );
        assert.equal(
          targetSocket.events.filter(kickLeave).length,
          1,
          'a peer kick sends voice:leave once to the kicked person',
        );
        const clearedOnB = await waitFor(
          async () =>
            !(await peerVoiceMembers(baseB)).some(
              (entry) => entry.channelId === kickVoice.id && entry.userId === kickTarget.id,
            ),
        );
        assert.equal(clearedOnB, true, 'a kick clears the removed voice seat on the peer machine');
        targetSocket.clear();
        targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: kickVoice.id }));
        assert.equal(
          await expectNo(
            targetSocket,
            (data) => data.type === 'voice:joined' && data.channelId === kickVoice.id,
          ),
          true,
          'the kicked person cannot rejoin the room',
        );
      } finally {
        ownerSocket.ws.close();
        targetSocket.ws.close();
      }

      /* member leave cross machines */
      stage = 'leave';
      {
        const leaver = await makeUser(ctx, 'leave');
        await joinGuild(baseA, moderatorInvite, leaver);
        const modSocket = await socketForA(moderator.cookie);
        const leaverSocket = await socketForB(leaver.cookie);
        try {
          await joinVoice(leaverSocket, kickVoice.id);
          await joinVoice(modSocket, kickVoice.id);
          await leaverSocket.next(
            (data) =>
              data.type === 'voice:join' &&
              data.channelId === kickVoice.id &&
              data.userId === moderator.id,
          );
          await modSocket.next(
            (data) =>
              data.type === 'voice:join' &&
              data.channelId === kickVoice.id &&
              data.userId === leaver.id,
          );
          modSocket.clear();
          leaverSocket.clear();
          leaverSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: kickVoice.id }));
          const leaveMatch = (data) =>
            data.type === 'voice:leave' &&
            data.channelId === kickVoice.id &&
            data.userId === leaver.id;
          await modSocket.next(leaveMatch);
          await sleep(250);
          assert.equal(
            modSocket.events.filter(leaveMatch).length,
            1,
            'a peer member leave announces the leave once to the other machine',
          );
          const clearedOnB = await waitFor(
            async () =>
              !(await peerVoiceMembers(baseB)).some(
                (entry) => entry.channelId === kickVoice.id && entry.userId === leaver.id,
              ),
          );
          assert.equal(clearedOnB, true, 'the leaver seat is gone on the peer machine');
        } finally {
          modSocket.ws.close();
          leaverSocket.ws.close();
        }
      }

      /* ban cross machines */
      stage = 'ban';
      {
        const target = await makeUser(ctx, 'ban');
        await joinGuild(baseA, moderatorInvite, target);
        const modSocket = await socketForA(moderator.cookie);
        const targetSocket = await socketForB(target.cookie);
        try {
          await joinVoice(targetSocket, kickVoice.id);
          await joinVoice(modSocket, kickVoice.id);
          await targetSocket.next(
            (data) =>
              data.type === 'voice:join' &&
              data.channelId === kickVoice.id &&
              data.userId === moderator.id,
          );
          await modSocket.next(
            (data) =>
              data.type === 'voice:join' &&
              data.channelId === kickVoice.id &&
              data.userId === target.id,
          );
          modSocket.clear();
          targetSocket.clear();
          const banned = await apiFetch(baseA, `/api/guilds/${moderatorGuild.id}/bans/${target.id}`, {
            method: 'PUT',
            cookie: moderator.cookie,
            body: { reason: 'Peer ban check' },
          });
          assert.equal(banned.status, 200, `peer ban: ${JSON.stringify(banned.data)}`);
          const leaveMatch = (data) =>
            data.type === 'voice:leave' &&
            data.channelId === kickVoice.id &&
            data.userId === target.id;
          await modSocket.next(leaveMatch);
          await targetSocket.next(leaveMatch);
          await targetSocket.next(
            (data) => data.type === 'guild:removed' && data.guildId === moderatorGuild.id,
          );
          await sleep(250);
          assert.equal(
            modSocket.events.filter(leaveMatch).length,
            1,
            'a peer ban sends voice:leave once to the moderator',
          );
          assert.equal(
            targetSocket.events.filter(leaveMatch).length,
            1,
            'a peer ban sends voice:leave once to the banned person',
          );
          const clearedOnB = await waitFor(
            async () =>
              !(await peerVoiceMembers(baseB)).some(
                (entry) => entry.channelId === kickVoice.id && entry.userId === target.id,
              ),
          );
          assert.equal(clearedOnB, true, 'a ban clears the peer machine voice seat');
          targetSocket.clear();
          targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: kickVoice.id }));
          assert.equal(
            await expectNo(
              targetSocket,
              (data) => data.type === 'voice:joined' && data.channelId === kickVoice.id,
            ),
            true,
            'a banned person cannot rejoin on the peer machine',
          );
        } finally {
          modSocket.ws.close();
          targetSocket.ws.close();
        }
      }

      /* timeout cross machines */
      stage = 'timeout';
      {
        const target = await makeUser(ctx, 'timeout');
        await joinGuild(baseA, moderatorInvite, target);
        const modSocket = await socketForA(moderator.cookie);
        const targetSocket = await socketForB(target.cookie);
        try {
          await joinVoice(targetSocket, kickVoice.id);
          await joinVoice(modSocket, kickVoice.id);
          await targetSocket.next(
            (data) =>
              data.type === 'voice:join' &&
              data.channelId === kickVoice.id &&
              data.userId === moderator.id,
          );
          await modSocket.next(
            (data) =>
              data.type === 'voice:join' &&
              data.channelId === kickVoice.id &&
              data.userId === target.id,
          );
          modSocket.clear();
          targetSocket.clear();
          const timedOut = await apiFetch(
            baseA,
            `/api/guilds/${moderatorGuild.id}/members/${target.id}/timeout`,
            {
              method: 'PATCH',
              cookie: moderator.cookie,
              body: { minutes: 60, reason: 'Peer timeout check' },
            },
          );
          assert.equal(timedOut.status, 200, `peer timeout: ${JSON.stringify(timedOut.data)}`);
          const leaveMatch = (data) =>
            data.type === 'voice:leave' &&
            data.channelId === kickVoice.id &&
            data.userId === target.id;
          await modSocket.next(leaveMatch);
          await targetSocket.next(leaveMatch);
          await sleep(250);
          assert.equal(
            modSocket.events.filter(leaveMatch).length,
            1,
            'a peer timeout sends voice:leave once to the moderator',
          );
          assert.equal(
            targetSocket.events.filter(leaveMatch).length,
            1,
            'a peer timeout sends voice:leave once to the timed-out person',
          );
          const clearedOnB = await waitFor(
            async () =>
              !(await peerVoiceMembers(baseB)).some(
                (entry) => entry.channelId === kickVoice.id && entry.userId === target.id,
              ),
          );
          assert.equal(clearedOnB, true, 'a timeout clears the peer machine voice seat');
          const clearedTimeout = await apiFetch(
            baseA,
            `/api/guilds/${moderatorGuild.id}/members/${target.id}/timeout`,
            { method: 'PATCH', cookie: moderator.cookie, body: { minutes: 0, reason: '' } },
          );
          assert.equal(clearedTimeout.status, 200, 'the peer timeout can be cleared');
        } finally {
          modSocket.ws.close();
          targetSocket.ws.close();
        }
      }

      /* channel delete */
      stage = 'channel-delete';
      {
      const channelTarget = await makeUser(ctx, 'channel');
      await joinGuild(baseA, moderatorInvite, channelTarget);
      const deleteVoiceResult = await apiFetch(baseA, `/api/guilds/${moderatorGuild.id}/channels`, {
        method: 'POST',
        cookie: moderator.cookie,
        body: { name: 'Peer Delete Voice', type: 'voice' },
      });
      assert.equal(deleteVoiceResult.status, 201, JSON.stringify(deleteVoiceResult.data));
      const deleteVoice = deleteVoiceResult.data.channel;
      const ownerSocket = await socketForA(moderator.cookie);
      const targetSocket = await socketForB(channelTarget.cookie);
      try {
        await joinVoice(targetSocket, deleteVoice.id);
        await joinVoice(ownerSocket, deleteVoice.id);
        await targetSocket.next(
          (data) =>
            data.type === 'voice:join' &&
            data.channelId === deleteVoice.id &&
            data.userId === moderator.id,
        );
        await ownerSocket.next(
          (data) =>
            data.type === 'voice:join' &&
            data.channelId === deleteVoice.id &&
            data.userId === channelTarget.id,
        );
        ownerSocket.clear();
        targetSocket.clear();
        const deleted = await apiFetch(baseA, `/api/channels/${deleteVoice.id}`, {
          method: 'DELETE',
          cookie: moderator.cookie,
        });
        assert.equal(deleted.status, 200, `peer channel delete: ${JSON.stringify(deleted.data)}`);
        await ownerSocket.next(
          (data) =>
            data.type === 'voice:leave' &&
            data.channelId === deleteVoice.id &&
            data.userId === channelTarget.id,
        );
        await targetSocket.next(
          (data) =>
            data.type === 'voice:leave' &&
            data.channelId === deleteVoice.id &&
            data.userId === channelTarget.id,
        );
        await ownerSocket.next(
          (data) => data.type === 'channel:delete' && data.channelId === deleteVoice.id,
        );
        await targetSocket.next(
          (data) => data.type === 'channel:delete' && data.channelId === deleteVoice.id,
        );
        const deleteLeave = (data) =>
          data.type === 'voice:leave' &&
          data.channelId === deleteVoice.id &&
          data.userId === channelTarget.id;
        await sleep(250);
        assert.equal(
          ownerSocket.events.filter(deleteLeave).length,
          1,
          'a peer channel delete sends voice:leave once to the moderator',
        );
        assert.equal(
          targetSocket.events.filter(deleteLeave).length,
          1,
          'a peer channel delete sends voice:leave once to the member',
        );
        const clearedOnB = await waitFor(
          async () =>
            !(await peerVoiceMembers(baseB)).some(
              (entry) => entry.channelId === deleteVoice.id,
            ),
        );
        assert.equal(
          clearedOnB,
          true,
          'deleting a voice channel clears its peer machine room',
        );
        targetSocket.clear();
        targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: deleteVoice.id }));
        assert.equal(
          await expectNo(
            targetSocket,
            (data) => data.type === 'voice:joined' && data.channelId === deleteVoice.id,
          ),
          true,
          'the deleted peer voice channel cannot be joined',
        );
      } finally {
        ownerSocket.ws.close();
        targetSocket.ws.close();
      }
      }
    }

    /* ------------------------- answered call across machines is not missed */
    stage = 'answered-call';
    {
      const caller = await makeUser(ctx, 'caller');
      const callee = await makeUser(ctx, 'callee');
      await db.run(
        `INSERT INTO friendships (id, requester_id, addressee_id, status, created_at)
         VALUES ($1, $2, $3, 'accepted', $4)`,
        [crypto.randomUUID(), caller.id, callee.id, Date.now()],
      );
      const dm = await apiFetch(baseA, '/api/dms', {
        method: 'POST',
        cookie: caller.cookie,
        body: { userId: callee.id },
      });
      assert.equal(dm.status, 201, `answered call DM: ${JSON.stringify(dm.data)}`);
      const dmId = dm.data.dm.id;
      const room = `dm:${dmId}`;
      const callerSocket = await socketForA(caller.cookie);
      const calleeSocket = await socketForB(callee.cookie);
      try {
        await joinVoice(callerSocket, room);
        const ring = await calleeSocket.next(
          (data) => data.type === 'dm:call' && data.dmId === dmId,
          2500,
        );
        assert.equal(ring.from.id, caller.id, 'the call rings the other machine');
        await joinVoice(calleeSocket, room);
        await callerSocket.next(
          (data) =>
            data.type === 'voice:join' &&
            data.channelId === room &&
            data.userId === callee.id,
          3000,
        );
        callerSocket.clear();
        calleeSocket.clear();
        // The callee hangs up first. The caller's client then leaves after
        // dm:call-end. Before the shared join record, the caller machine
        // recorded the answered callee as a missed call.
        calleeSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
        const endedCaller = await callerSocket.next(
          (data) => data.type === 'dm:call-end' && data.dmId === dmId,
          3000,
        );
        assert.equal(
          endedCaller.dmId,
          dmId,
          'a callee hang-up ends the call on the caller machine',
        );
        callerSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
        await sleep(600);
        const callerMissed = await apiFetch(baseA, `/api/dms/${dmId}/missed`, {
          cookie: caller.cookie,
        });
        const calleeMissed = await apiFetch(baseA, `/api/dms/${dmId}/missed`, {
          cookie: callee.cookie,
        });
        assert.equal(callerMissed.status, 200);
        assert.equal(calleeMissed.status, 200);
        assert.deepEqual(
          callerMissed.data.missed,
          [],
          'the caller has no missed call after an answered hang-up',
        );
        assert.deepEqual(
          calleeMissed.data.missed,
          [],
          'the callee has no missed call after hanging up an answered call',
        );
        assert.equal(
          callerSocket.events.some(
            (event) => event.type === 'dm:missed' && event.dmId === dmId,
          ),
          false,
          'the caller receives no missed-call event for an answered call',
        );
        assert.equal(
          calleeSocket.events.some(
            (event) => event.type === 'dm:missed' && event.dmId === dmId,
          ),
          false,
          'the callee receives no missed-call event after hanging up an answered call',
        );
      } finally {
        callerSocket.ws.close();
        calleeSocket.ws.close();
      }
    }

    /* --------------------------------- the peer bus drops a duplicate event id */
    stage = 'bus-dedupe';
    {
      const listener = await makeUser(ctx, 'bus');
      const listenerSocket = await socketForB(listener.cookie);
      try {
        listenerSocket.clear();
        const marker = `bus-dup-${suffix}`;
        const eventId = crypto.randomUUID();
        const body = JSON.stringify({
          eventId,
          from: 'peer-test-other',
          userIds: [listener.id],
          payload: { type: 'voice:error', message: marker },
        });
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const response = await fetch(`${baseB}/internal/bus`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-cove-bus': BUS_SECRET },
            body,
          });
          assert.equal(response.status, 204, 'the bus accepts a private event');
        }
        await sleep(350);
        assert.equal(
          listenerSocket.events.filter((event) => event.message === marker).length,
          1,
          'a repeated bus event id is delivered only once',
        );
      } finally {
        listenerSocket.ws.close();
      }
    }

    if (moderatorGuild) {
      await apiFetch(baseA, `/api/guilds/${moderatorGuild.id}`, {
        method: 'DELETE',
        cookie: moderator.cookie,
      }).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof Error) error.message = `voicePeers stage ${stage}: ${error.message}`;
    throw error;
  } finally {
    await stopPeers(peers);
  }
}
