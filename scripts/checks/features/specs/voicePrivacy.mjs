// Voice access and eviction checks using two local app processes and a throwaway database.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { apiFetch, createSocketFor, createUserWithSession, freePort, sleep } from '../helpers.mjs';

const SECRET = 'privacy-peer-test-secret-0123456789';

async function startPeer(port, other) {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      COVE_PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      SITE_ORIGIN: base,
      COVE_PEERS: other,
      COVE_BUS_SECRET: SECRET,
      COVE_PERM_CACHE_MS: '15000',
      OPERATOR_USERNAME: 'feature_owner',
      COVE_RING_TIMEOUT_MS: '1500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += String(chunk); });
  child.stderr.on('data', (chunk) => { log += String(chunk); });
  for (let i = 0; i < 200; i += 1) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`${base}/api/config`)).ok) return { base, child };
    } catch { /* starting */ }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error(`privacy peer did not start: ${log.slice(-2000)}`);
}

async function stopPeer(peer) {
  if (!peer || peer.child.exitCode !== null) return;
  const exited = new Promise((resolve) => peer.child.once('exit', resolve));
  peer.child.kill('SIGTERM');
  await Promise.race([exited, sleep(1500)]);
  if (peer.child.exitCode === null) peer.child.kill('SIGKILL');
}

async function makeUser(ctx, label) {
  return createUserWithSession(ctx.db, ctx.hashPassword(ctx.password), `privacy_${label}`);
}

async function joinVoice(socket, channelId) {
  socket.ws.send(JSON.stringify({ type: 'voice:join', channelId }));
  await socket.next((event) => event.type === 'voice:joined' && event.channelId === channelId);
}

function signal(socket, channelId, target, marker) {
  socket.ws.send(JSON.stringify({ type: 'rtc', channelId, to: target, data: { kind: 'test', marker } }));
}

async function noSignal(from, to, room, id) {
  const marker = crypto.randomUUID();
  to.clear();
  signal(from, room, id, marker);
  await sleep(700);
  assert.equal(to.events.some((event) => event.type === 'rtc' && event.data?.marker === marker), false,
    'a denied person cannot send call data');
}

async function peerMembers(base) {
  const response = await fetch(`${base}/internal/voice`, { headers: { 'x-cove-bus': SECRET } });
  assert.equal(response.status, 200);
  return (await response.json()).members;
}

async function waitAbsent(base, room, userId) {
  for (let i = 0; i < 40; i += 1) {
    if (!(await peerMembers(base)).some((entry) => entry.channelId === room && entry.userId === userId)) return;
    await sleep(100);
  }
  assert.fail('peer voice seat remained after access removal');
}

async function friends(db, a, b) {
  await db.run("INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1,$2,$3,'accepted',$4)",
    [crypto.randomUUID(), a, b, Date.now()]);
}

export async function runVoicePrivacyChecks(ctx) {
  const portA = await freePort();
  const portB = await freePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;
  let a;
  let b;
  const sockets = [];
  let stage = 'startup';
  try {
    a = await startPeer(portA, baseB);
    b = await startPeer(portB, baseA);
    const socketA = createSocketFor(baseA);
    const socketB = createSocketFor(baseB);
    const open = async (factory, user) => {
      const socket = await factory(user.cookie);
      sockets.push(socket);
      return socket;
    };
    const moderator = await makeUser(ctx, 'owner');
    const target = await makeUser(ctx, 'target');
    const hidden = await makeUser(ctx, 'hidden');
    const made = await apiFetch(baseA, '/api/guilds', {
      method: 'POST', cookie: moderator.cookie, body: { name: 'Voice privacy check' },
    });
    assert.equal(made.status, 201);
    const guild = made.data.guild;
    let invite = guild.inviteCode;
    if (!invite) {
      const settings = await apiFetch(baseA, `/api/guilds/${guild.id}/settings`, { cookie: moderator.cookie });
      invite = settings.data.invites[0].code;
    }
    for (const user of [target, hidden]) {
      const joined = await apiFetch(baseA, `/api/invites/${invite}`, { method: 'POST', cookie: user.cookie });
      assert.equal(joined.status, 200);
    }
    const madeVoice = await apiFetch(baseA, `/api/guilds/${guild.id}/channels`, {
      method: 'POST', cookie: moderator.cookie, body: { name: 'Hidden voice', type: 'voice' },
    });
    assert.equal(madeVoice.status, 201);
    const room = madeVoice.data.channel.id;
    const role = await apiFetch(baseA, `/api/guilds/${guild.id}/roles`, {
      method: 'POST', cookie: moderator.cookie, body: { name: 'Voice viewers', permissions: [] },
    });
    assert.equal(role.status, 201);
    const roleId = role.data.role.id;
    const setOverride = (roleIdValue, allow, deny) => apiFetch(baseA, `/api/channels/${room}/permissions`, {
      method: 'PUT', cookie: moderator.cookie, body: { roleId: roleIdValue, allow, deny },
    });
    assert.equal((await setOverride('member', [], ['viewChannel'])).status, 200);
    assert.equal((await setOverride(roleId, ['viewChannel'], [])).status, 200);
    const assign = (roleIds) => apiFetch(baseA, `/api/guilds/${guild.id}/members/${target.id}/roles`, {
      method: 'PUT', cookie: moderator.cookie, body: { roleIds },
    });
    assert.equal((await assign([roleId])).status, 200);
    const modSocket = await open(socketA, moderator);
    const targetSocket = await open(socketB, target);
    const hiddenSocket = await open(socketA, hidden);
    stage = 'hidden events and role removal';
    hiddenSocket.clear();
    await joinVoice(targetSocket, room);
    await joinVoice(modSocket, room);
    await sleep(250);
    assert.equal(hiddenSocket.events.some((event) => event.channelId === room && event.type.startsWith('voice:')), false,
      'a hidden member hears no joins');
    const marker = crypto.randomUUID();
    modSocket.clear();
    signal(targetSocket, room, moderator.id, marker);
    await modSocket.next((event) => event.type === 'rtc' && event.data?.marker === marker);
    modSocket.clear();
    targetSocket.clear();
    hiddenSocket.clear();
    assert.equal((await assign([])).status, 200);
    const left = (event) => event.type === 'voice:leave' && event.channelId === room && event.userId === target.id;
    await modSocket.next(left);
    await targetSocket.next(left);
    await waitAbsent(baseB, room, target.id);
    await noSignal(targetSocket, modSocket, room, moderator.id);
    assert.equal(hiddenSocket.events.some((event) => event.channelId === room && event.type.startsWith('voice:')), false,
      'a hidden member hears no leave when another person loses access');
    assert.equal(targetSocket.events.filter(left).length, 1, 'the affected person receives one leave');

    stage = 'channel permission removal';
    assert.equal((await assign([roleId])).status, 200);
    targetSocket.clear();
    await joinVoice(targetSocket, room);
    modSocket.clear();
    targetSocket.clear();
    assert.equal((await setOverride(roleId, [], ['viewChannel'])).status, 200);
    await modSocket.next(left);
    await targetSocket.next(left);
    await waitAbsent(baseB, room, target.id);
    await noSignal(targetSocket, modSocket, room, moderator.id);

    stage = 'moderation signaling';
    assert.equal((await setOverride('member', [], [])).status, 200);
    assert.equal((await setOverride(roleId, [], [])).status, 200);
    for (const action of ['kick', 'ban', 'timeout', 'suspend']) {
      const person = await makeUser(ctx, action);
      assert.equal((await apiFetch(baseA, `/api/invites/${invite}`, { method: 'POST', cookie: person.cookie })).status, 200);
      const personSocket = await open(socketB, person);
      await joinVoice(personSocket, room);
      modSocket.clear();
      const before = crypto.randomUUID();
      signal(personSocket, room, moderator.id, before);
      await modSocket.next((event) => event.type === 'rtc' && event.data?.marker === before);
      let result;
      if (action === 'kick') result = await apiFetch(baseA, `/api/guilds/${guild.id}/members/${person.id}`, { method: 'DELETE', cookie: moderator.cookie });
      if (action === 'ban') result = await apiFetch(baseA, `/api/guilds/${guild.id}/bans/${person.id}`, { method: 'PUT', cookie: moderator.cookie, body: { reason: 'privacy test' } });
      if (action === 'timeout') result = await apiFetch(baseA, `/api/guilds/${guild.id}/members/${person.id}/timeout`, { method: 'PATCH', cookie: moderator.cookie, body: { minutes: 60 } });
      if (action === 'suspend') {
        // Check fresh authorization while the socket is still open, before a
        // separate operator request closes it on the other machine.
        await ctx.db.run('UPDATE users SET suspended_at = $1, suspended_until = $2 WHERE id = $3', [Date.now(), Date.now() + 60000, person.id]);
        await noSignal(personSocket, modSocket, room, moderator.id);
        await ctx.db.run('UPDATE users SET suspended_at = NULL, suspended_until = NULL WHERE id = $1', [person.id]);
        result = await apiFetch(baseA, `/api/admin/users/${person.id}/suspend`, { method: 'POST', cookie: ctx.owner, body: { reason: 'privacy test', durationHours: 1 } });
      }
      assert.equal(result.status, 200, `${action} accepted`);
      if (action !== 'suspend') await noSignal(personSocket, modSocket, room, moderator.id);
      else assert.equal(await personSocket.closed, 4401, 'suspension closes the peer socket');
      await waitAbsent(baseB, room, person.id);
      personSocket.ws.close();
    }
    stage = 'channel deletion';
    const deleteTarget = await makeUser(ctx, 'delete');
    assert.equal((await apiFetch(baseA, `/api/invites/${invite}`, { method: 'POST', cookie: deleteTarget.cookie })).status, 200);
    const deleteSocket = await open(socketB, deleteTarget);
    await joinVoice(deleteSocket, room);
    assert.equal((await apiFetch(baseA, `/api/channels/${room}`, { method: 'DELETE', cookie: moderator.cookie })).status, 200);
    await noSignal(deleteSocket, modSocket, room, moderator.id);
    await waitAbsent(baseB, room, deleteTarget.id);

    stage = 'direct call block';
    const direct = await makeUser(ctx, 'direct');
    await friends(ctx.db, moderator.id, direct.id);
    const dm = await apiFetch(baseA, '/api/dms', { method: 'POST', cookie: moderator.cookie, body: { userId: direct.id } });
    assert.equal(dm.status, 201);
    const dmRoom = `dm:${dm.data.dm.id}`;
    const directSocket = await open(socketB, direct);
    await joinVoice(modSocket, dmRoom);
    await joinVoice(directSocket, dmRoom);
    assert.equal((await apiFetch(baseA, `/api/blocks/${direct.id}`, { method: 'POST', cookie: moderator.cookie })).status, 200);
    await waitAbsent(baseB, dmRoom, direct.id);
    await noSignal(directSocket, modSocket, dmRoom, moderator.id);
    await noSignal(modSocket, directSocket, dmRoom, direct.id);

    stage = 'group removal';
    const groupA = await makeUser(ctx, 'groupa');
    const groupB = await makeUser(ctx, 'groupb');
    await friends(ctx.db, moderator.id, groupA.id);
    await friends(ctx.db, moderator.id, groupB.id);
    const group = await apiFetch(baseA, '/api/dms/group', { method: 'POST', cookie: moderator.cookie,
      body: { userIds: [groupA.id, groupB.id], name: 'Privacy group' } });
    assert.equal(group.status, 201);
    const groupId = group.data.dm.id;
    const groupRoom = `dm:${groupId}`;
    const groupSocket = await open(socketB, groupA);
    await joinVoice(groupSocket, groupRoom);
    await joinVoice(modSocket, groupRoom);
    assert.equal((await apiFetch(baseA, `/api/dms/${groupId}/members/${groupA.id}`, { method: 'DELETE', cookie: moderator.cookie })).status, 200);
    await waitAbsent(baseB, groupRoom, groupA.id);
    await noSignal(groupSocket, modSocket, groupRoom, moderator.id);
    // Removing one person from the remaining two closes the group and all seats.
    assert.equal((await apiFetch(baseA, `/api/dms/${groupId}/members/${groupB.id}`, { method: 'DELETE', cookie: moderator.cookie })).status, 200);
    await waitAbsent(baseA, groupRoom, moderator.id);

    stage = 'group block';
    const blocked = await makeUser(ctx, 'blockedgroup');
    const companion = await makeUser(ctx, 'groupcompanion');
    await friends(ctx.db, moderator.id, blocked.id);
    await friends(ctx.db, moderator.id, companion.id);
    const blockGroup = await apiFetch(baseA, '/api/dms/group', { method: 'POST', cookie: moderator.cookie,
      body: { userIds: [blocked.id, companion.id], name: 'Block group' } });
    assert.equal(blockGroup.status, 201);
    const blockRoom = `dm:${blockGroup.data.dm.id}`;
    const blockedSocket = await open(socketB, blocked);
    await joinVoice(blockedSocket, blockRoom);
    await joinVoice(modSocket, blockRoom);
    assert.equal((await apiFetch(baseA, `/api/blocks/${blocked.id}`, { method: 'POST', cookie: moderator.cookie })).status, 200);
    await waitAbsent(baseB, blockRoom, blocked.id);
    await noSignal(blockedSocket, modSocket, blockRoom, moderator.id);
  } catch (error) {
    if (error instanceof Error) error.message = `voice privacy ${stage}: ${error.message}`;
    throw error;
  } finally {
    for (const socket of sockets) socket.ws.close();
    await stopPeer(a);
    await stopPeer(b);
  }
}
