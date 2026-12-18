// Two app processes share one throwaway feature database. These checks cover
// the last seat, a join held while a moderator removes access, and a lost peer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  apiFetch,
  createSocketFor,
  createUserWithSession,
  freePort,
  sleep,
} from '../helpers.mjs';

const SECRET = 'admission-check-secret-0123456789';

async function startPeer(port, peer) {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      COVE_PORT: String(port),
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      SITE_ORIGIN: base,
      COVE_PEERS: peer,
      COVE_BUS_SECRET: SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += String(chunk); });
  child.stderr.on('data', (chunk) => { logs += String(chunk); });
  child.on('error', (error) => { logs += error.message; });
  for (let i = 0; i < 160; i += 1) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`${base}/api/config`)).ok) return { base, child };
    } catch {
      // Still starting.
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error(`admission peer did not start: ${logs.slice(-3000)}`);
}

async function stop(peer) {
  if (!peer || peer.child.exitCode !== null) return;
  const exit = new Promise((resolve) => peer.child.once('exit', resolve));
  peer.child.kill('SIGTERM');
  await Promise.race([exit, sleep(1500)]);
  if (peer.child.exitCode === null) peer.child.kill('SIGKILL');
}

async function voiceResult(socket, channelId) {
  return socket.next(
    (event) => event.type === 'voice:error' ||
      (event.type === 'voice:joined' && event.channelId === channelId),
    10000,
  );
}

async function members(base, channelId) {
  const response = await fetch(`${base}/internal/voice`, {
    headers: { 'x-cove-bus': SECRET },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  return data.members.filter((entry) => entry.channelId === channelId).map((entry) => entry.userId);
}

export async function runVoiceAdmissionChecks(ctx) {
  const { db } = ctx;
  const passwordHash = ctx.hashPassword(ctx.password);
  const user = (name) => createUserWithSession(db, passwordHash, `admit_${name}`);
  const portA = await freePort();
  const portB = await freePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;
  const sockets = [];
  let peerA;
  let peerB;
  let guild;
  let moderator;
  let gate;
  try {
    peerA = await startPeer(portA, baseB);
    peerB = await startPeer(portB, baseA);
    moderator = await user('owner');
    const made = await apiFetch(baseA, '/api/guilds', {
      method: 'POST', cookie: moderator.cookie, body: { name: 'Admission check' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    guild = made.data.guild;
    const settings = await apiFetch(baseA, `/api/guilds/${guild.id}/settings`, {
      cookie: moderator.cookie,
    });
    const invite = guild.inviteCode ?? settings.data?.invites?.[0]?.code;
    assert.ok(invite);
    const createVoice = async (name) => {
      const response = await apiFetch(baseA, `/api/guilds/${guild.id}/channels`, {
        method: 'POST', cookie: moderator.cookie, body: { name, type: 'voice' },
      });
      assert.equal(response.status, 201, JSON.stringify(response.data));
      return response.data.channel.id;
    };
    const channel = await createVoice('Last seat');
    const joinServer = async (person) => {
      const response = await apiFetch(baseA, `/api/invites/${invite}`, {
        method: 'POST', cookie: person.cookie,
      });
      assert.equal(response.status, 200, JSON.stringify(response.data));
    };
    const open = async (base, person) => {
      const socket = await createSocketFor(base)(person.cookie);
      sockets.push(socket);
      return socket;
    };
    const occupants = [];
    for (let i = 0; i < 7; i += 1) {
      const person = await user(`seat${i}`);
      await joinServer(person);
      const socket = await open(i % 2 ? baseB : baseA, person);
      socket.ws.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
      assert.equal((await voiceResult(socket, channel)).type, 'voice:joined');
      occupants.push(person);
    }
    const first = await user('first');
    const second = await user('second');
    await joinServer(first);
    await joinServer(second);
    const firstSocket = await open(baseA, first);
    const secondSocket = await open(baseB, second);
    firstSocket.clear();
    secondSocket.clear();
    firstSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
    secondSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: channel }));
    const results = await Promise.all([voiceResult(firstSocket, channel), voiceResult(secondSocket, channel)]);
    assert.equal(results.filter((event) => event.type === 'voice:joined').length, 1,
      'only one simultaneous join takes the last seat');
    assert.equal(results.filter((event) => event.type === 'voice:error' && /full/i.test(event.message)).length, 1);
    const seats = [...new Set([...(await members(baseA, channel)), ...(await members(baseB, channel))])];
    assert.equal(seats.length, 8, 'the combined room never exceeds eight people');

    for (const action of ['kick', 'ban', 'timeout', 'delete']) {
      const raceChannel = await createVoice(`Race ${action}`);
      const target = await user(action);
      await joinServer(target);
      const targetSocket = await open(baseB, target);
      gate = await db.pool.connect();
      await gate.query('BEGIN');
      await gate.query("SELECT pg_advisory_xact_lock(hashtextextended('cove:voice:' || $1, 0))", [raceChannel]);
      targetSocket.clear();
      targetSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: raceChannel }));
      // Verify that the real peer reached the lock before changing access.
      let waiting = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const pending = await db.one(
          `SELECT 1 AS waiting FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted LIMIT 1`,
        );
        if (pending) { waiting = true; break; }
        await sleep(50);
      }
      assert.equal(waiting, true, `the ${action} race reached the room lock`);
      let response;
      if (action === 'kick') {
        response = await apiFetch(baseA, `/api/guilds/${guild.id}/members/${target.id}`, {
          method: 'DELETE', cookie: moderator.cookie,
        });
      } else if (action === 'ban') {
        response = await apiFetch(baseA, `/api/guilds/${guild.id}/bans/${target.id}`, {
          method: 'PUT', cookie: moderator.cookie, body: { reason: 'Admission race' },
        });
      } else if (action === 'timeout') {
        response = await apiFetch(baseA, `/api/guilds/${guild.id}/members/${target.id}/timeout`, {
          method: 'PATCH', cookie: moderator.cookie, body: { minutes: 60 },
        });
      } else {
        response = await apiFetch(baseA, `/api/channels/${raceChannel}`, {
          method: 'DELETE', cookie: moderator.cookie,
        });
      }
      assert.equal(response.status, 200, JSON.stringify(response.data));
      await gate.query('COMMIT');
      gate.release();
      gate = null;
      await sleep(700);
      assert.equal(targetSocket.events.some((event) => event.type === 'voice:joined' && event.channelId === raceChannel), false,
        `a join held across ${action} does not use old access`);
      assert.equal((await members(baseB, raceChannel)).includes(target.id), false,
        `${action} leaves no seat on the other machine`);
    }

    // Joining on another machine clears the person's old remote seat and tells
    // the people in that old room, so one account cannot sit in two rooms.
    const oldRoom = await createVoice('Old room');
    const newRoom = await createVoice('New room');
    const mover = await user('mover');
    const watcher = await user('watcher');
    await joinServer(mover);
    await joinServer(watcher);
    const moverB = await open(baseB, mover);
    const watcherB = await open(baseB, watcher);
    moverB.ws.send(JSON.stringify({ type: 'voice:join', channelId: oldRoom }));
    assert.equal((await voiceResult(moverB, oldRoom)).type, 'voice:joined');
    watcherB.ws.send(JSON.stringify({ type: 'voice:join', channelId: oldRoom }));
    assert.equal((await voiceResult(watcherB, oldRoom)).type, 'voice:joined');
    watcherB.clear();
    const moverA = await open(baseA, mover);
    moverA.ws.send(JSON.stringify({ type: 'voice:join', channelId: newRoom }));
    assert.equal((await voiceResult(moverA, newRoom)).type, 'voice:joined');
    assert.equal((await members(baseB, oldRoom)).includes(mover.id), false,
      'the old remote seat is cleared after the new join');
    await watcherB.next((event) =>
      event.type === 'voice:leave' && event.channelId === oldRoom && event.userId === mover.id,
      10000);
    assert.equal((await members(baseA, newRoom)).includes(mover.id), true);

    // A stage on machine A moves the seat of a listener on machine B.
    const stageMade = await apiFetch(baseA, `/api/guilds/${guild.id}/channels`, {
      method: 'POST', cookie: moderator.cookie, body: { name: 'Cross stage', type: 'stage' },
    });
    assert.equal(stageMade.status, 201, JSON.stringify(stageMade.data));
    const crossStage = stageMade.data.channel.id;
    const stageSeat = async (personId) => {
      const response = await fetch(`${baseB}/internal/voice`, {
        headers: { 'x-cove-bus': SECRET },
      });
      const data = await response.json();
      return data.members.find(
        (entry) => entry.channelId === crossStage && entry.userId === personId,
      );
    };
    const modSocket = await open(baseA, moderator);
    const listener = await user('listener');
    await joinServer(listener);
    const listenerB = await open(baseB, listener);
    modSocket.clear();
    modSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: crossStage }));
    const modJoined = await voiceResult(modSocket, crossStage);
    assert.equal(modJoined.stageRole, 'speaker', 'the first joiner speaks on its machine');
    listenerB.clear();
    listenerB.ws.send(JSON.stringify({ type: 'voice:join', channelId: crossStage }));
    const listenerJoined = await listenerB.next(
      (event) => event.type === 'voice:joined' && event.channelId === crossStage,
      10000,
    );
    assert.equal(listenerJoined.stageRole, 'listener', 'a later joiner listens across machines');
    // A listener on B cannot unmute; the server keeps the seat muted.
    modSocket.clear();
    listenerB.ws.send(JSON.stringify({ type: 'voice:state', channelId: crossStage, muted: false }));
    const keptMuted = await modSocket.next(
      (event) => event.type === 'voice:state' &&
        event.channelId === crossStage && event.userId === listener.id,
      6000,
    );
    assert.equal(keptMuted.muted, true, 'a listener on another machine stays muted');
    // A moderator on A invites the listener on B to speak.
    modSocket.clear();
    listenerB.clear();
    modSocket.ws.send(JSON.stringify({
      type: 'voice:stage', channelId: crossStage, action: 'invite', targetId: listener.id,
    }));
    const promoted = await listenerB.next(
      (event) => event.type === 'voice:stage' &&
        event.channelId === crossStage && event.userId === listener.id && event.stageRole === 'speaker',
      6000,
    );
    assert.equal(promoted.stageRole, 'speaker', 'invite reaches the other machine');
    assert.equal((await stageSeat(listener.id))?.stageRole, 'speaker', 'the remote seat becomes a speaker');
    // Send the speaker back to the audience; the remote seat is muted there.
    modSocket.clear();
    listenerB.clear();
    modSocket.ws.send(JSON.stringify({
      type: 'voice:stage', channelId: crossStage, action: 'audience', targetId: listener.id,
    }));
    const demoted = await listenerB.next(
      (event) => event.type === 'voice:stage' &&
        event.channelId === crossStage && event.userId === listener.id && event.stageRole === 'listener',
      6000,
    );
    assert.equal(demoted.muted, true, 'moving to the audience mutes the remote seat');
    const movedSeat = await stageSeat(listener.id);
    assert.equal(movedSeat?.stageRole, 'listener');
    assert.equal(movedSeat?.muted, true, 'the remote machine stores the listener muted');

    await stop(peerB);
    peerB = null;
    const offlineChannel = await createVoice('Peer offline');
    const offlineSocket = await open(baseA, moderator);
    offlineSocket.clear();
    offlineSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: offlineChannel }));
    const unavailable = await voiceResult(offlineSocket, offlineChannel);
    assert.equal(unavailable.type, 'voice:error', 'an unreachable peer cannot be treated as empty');
    assert.match(unavailable.message, /unavailable/i);
    assert.deepEqual(await members(baseA, offlineChannel), []);
  } finally {
    if (gate) {
      await gate.query('ROLLBACK').catch(() => undefined);
      gate.release();
    }
    for (const socket of sockets) socket.ws.close();
    if (guild && moderator && peerA) {
      await apiFetch(baseA, `/api/guilds/${guild.id}`, {
        method: 'DELETE', cookie: moderator.cookie,
      }).catch(() => undefined);
    }
    await stop(peerB);
    await stop(peerA);
  }
}
