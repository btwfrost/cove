// Two local Cove processes, with a fault proxy between them. The database is
// the disposable feature-test database; no external service is touched.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import {
  apiFetch,
  createSocketFor,
  createUserWithSession,
  freePort,
  sleep,
} from '../helpers.mjs';
import { checkPeers } from '../../peer-watch.mjs';

const SECRET = 'resilience-check-secret-0123456789';

async function waitUntil(check, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}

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
      OPERATOR_USERNAME: 'feature_owner',
      COVE_PERM_CACHE_MS: '0',
      COVE_PEERS: peer,
      COVE_BUS_SECRET: SECRET,
      MAIL_API_KEY: '',
      MAIL_SECRET_API: '',
      MAILJET_API_KEY: '',
      MAILJET_SECRET_KEY: '',
      R2_ACCOUNT_ID: '',
      R2_ACCESS_KEY_ID: '',
      R2_SECRET_ACCESS_KEY: '',
      R2_BUCKET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log = (log + String(chunk)).slice(-5000); });
  child.stderr.on('data', (chunk) => { log = (log + String(chunk)).slice(-5000); });
  const ready = await waitUntil(async () => {
    if (child.exitCode !== null) return false;
    try { return (await fetch(`${base}/api/config`)).ok; } catch { return false; }
  }, 20000);
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`peer failed to start: ${log}`);
  }
  return { base, child };
}

async function stopPeer(peer, signal = 'SIGTERM') {
  if (!peer || peer.child.exitCode !== null || peer.child.signalCode !== null) return;
  const exited = new Promise((resolve) => peer.child.once('exit', resolve));
  peer.child.kill(signal);
  await Promise.race([exited, sleep(4000)]);
  if (peer.child.exitCode === null && peer.child.signalCode === null) {
    peer.child.kill('SIGKILL');
    await Promise.race([exited, sleep(2000)]);
  }
  assert.ok(peer.child.exitCode !== null || peer.child.signalCode !== null, 'peer stopped');
}

async function startFaultProxy(target) {
  let faultUser = null;
  let attempts = 0;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      let event = null;
      if (req.url === '/internal/bus' && body.length) {
        try { event = JSON.parse(body.toString('utf8')); } catch { /* normal proxy */ }
      }
      const fault = event?.payload?.type === 'voice:state' && event.payload.userId === faultUser;
      if (fault) attempts += 1;
      const headers = { 'x-cove-bus': SECRET };
      if (body.length) headers['content-type'] = 'application/json';
      const forward = () => fetch(`${target}${req.url}`, {
        method: req.method,
        headers,
        ...(body.length ? { body } : {}),
        signal: AbortSignal.timeout(2500),
      });
      const answer = await forward();
      const bytes = Buffer.from(await answer.arrayBuffer());
      if (fault && attempts === 1) {
        // The peer got the event, but the acknowledgement was lost.
        await sleep(200);
        res.writeHead(503).end();
        return;
      }
      if (fault && attempts === 2) {
        // Deliver the retry twice, with the same event id, after a delay.
        await sleep(250);
        const repeated = await forward();
        await repeated.arrayBuffer();
      }
      res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') || 'application/json' });
      res.end(bytes);
    } catch {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    arm(userId) { faultUser = userId; attempts = 0; },
    attempts: () => attempts,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

async function voiceMembers(base) {
  const response = await fetch(`${base}/internal/voice`, { headers: { 'x-cove-bus': SECRET } });
  assert.equal(response.status, 200);
  return (await response.json()).members;
}

async function join(socket, room) {
  socket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
  return socket.next((event) => event.type === 'voice:joined' && event.channelId === room, 10000);
}

export async function runVoiceResilienceChecks(ctx) {
  const { db, hashPassword, password } = ctx;
  const makeUser = (label) => createUserWithSession(db, hashPassword(password), label);
  const owner = await makeUser('vr_owner');
  const member = await makeUser('vr_member');
  const portA = await freePort();
  const portB = await freePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;
  const proxy = await startFaultProxy(baseB);
  let a;
  let b;
  let stale;
  let ownerSocket;
  let memberSocket;
  let guildId;
  try {
    a = await startPeer(portA, proxy.base);
    b = await startPeer(portB, baseA);
    const made = await apiFetch(baseA, '/api/guilds', {
      method: 'POST', cookie: owner.cookie, body: { name: 'Resilience check' },
    });
    assert.equal(made.status, 201);
    guildId = made.data.guild.id;
    let invite = made.data.guild.inviteCode;
    if (!invite) {
      const settings = await apiFetch(baseA, `/api/guilds/${guildId}/settings`, { cookie: owner.cookie });
      invite = settings.data?.invites?.[0]?.code;
    }
    assert.ok(invite);
    const joinedGuild = await apiFetch(baseA, `/api/invites/${invite}`, {
      method: 'POST', cookie: member.cookie,
    });
    assert.equal(joinedGuild.status, 200);
    const madeVoice = await apiFetch(baseA, `/api/guilds/${guildId}/channels`, {
      method: 'POST', cookie: owner.cookie, body: { name: 'Resilience voice', type: 'voice' },
    });
    assert.equal(madeVoice.status, 201);
    const room = madeVoice.data.channel.id;
    ownerSocket = await createSocketFor(baseA)(owner.cookie);
    memberSocket = await createSocketFor(baseB)(member.cookie);
    await join(memberSocket, room);
    await join(ownerSocket, room);
    await memberSocket.next((event) => event.type === 'voice:join' && event.userId === owner.id);
    ownerSocket.clear();
    memberSocket.clear();

    // A lost response forces a retry. The proxy then delivers the retry twice.
    proxy.arm(owner.id);
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:state', channelId: room, muted: true }));
    const state = (event) => event.type === 'voice:state' && event.channelId === room && event.userId === owner.id;
    await memberSocket.next(state, 10000);
    assert.ok(await waitUntil(() => proxy.attempts() >= 2, 10000), 'the lost response causes a retry');
    await sleep(700);
    assert.equal(memberSocket.events.filter(state).length, 1, 'repeated event is delivered once');
    const firstHealth = await apiFetch(baseA, '/api/status');
    const peerHealth = await apiFetch(baseB, '/api/status');
    assert.equal(firstHealth.data?.peerNetwork?.enabled, true, 'the peer network is on');
    assert.equal(firstHealth.data?.peerNetwork?.configured, 1, 'one peer is configured');
    assert.equal(firstHealth.data?.peerNetwork?.answered, 1, 'the live peer answered');
    assert.equal(firstHealth.data?.peerNetwork?.failed, 0, 'no peer failed');
    assert.ok(firstHealth.data?.voice?.peerErrors >= 1, 'the failed acknowledgement is counted');
    assert.ok(peerHealth.data?.voice?.duplicateEvents >= 2, 'both repeated copies are counted');
    const privateSnapshot = await fetch(`${baseB}/internal/voice-health`, {
      headers: { 'x-cove-bus': SECRET },
    });
    assert.equal(privateSnapshot.status, 200, 'the authenticated private snapshot answers');
    const snapshot = await privateSnapshot.json();
    assert.ok(snapshot.machineId && Array.isArray(snapshot.onlineIds));
    assert.ok(snapshot.members.some((entry) => entry.channelId === room && entry.userId === member.id));
    assert.ok(snapshot.onlineIds.includes(member.id), 'the snapshot includes locally connected users');

    // Kill a peer with an occupied room. The restarted process must not retain
    // a ghost seat. The surviving room and its socket must remain open.
    await stopPeer(b, 'SIGKILL');
    await memberSocket.closed;
    const localWhileDown = await voiceMembers(baseA);
    assert.ok(localWhileDown.some((entry) => entry.channelId === room && entry.userId === owner.id));
    b = await startPeer(portB, baseA);
    assert.equal((await voiceMembers(baseB)).some((entry) => entry.channelId === room), false,
      'restarting a peer clears its old room');
    assert.equal(ownerSocket.ws.readyState, 1, 'the other machine keeps its socket');

    // A socket reconnects to the restarted machine and joins the live room.
    memberSocket = await createSocketFor(baseB)(member.cookie);
    const answer = await join(memberSocket, room);
    assert.ok(answer.peers.includes(owner.id), 'the reconnected person sees the surviving seat');
    await ownerSocket.next((event) =>
      event.type === 'voice:join' && event.channelId === room && event.userId === member.id, 10000);
    ownerSocket.clear();
    memberSocket.ws.close();
    await memberSocket.closed;
    await ownerSocket.next((event) =>
      event.type === 'voice:leave' && event.channelId === room && event.userId === member.id, 10000);
    assert.ok(await waitUntil(async () =>
      !(await voiceMembers(baseB)).some((entry) => entry.channelId === room && entry.userId === member.id)),
      'disconnect clears the seat on the restarted machine');

    const status = await apiFetch(baseA, '/api/status');
    assert.equal(status.status, 200);
    assert.ok(status.data.voice && Number.isInteger(status.data.voice.localSeats));
    assert.equal(JSON.stringify(status.data.voice).includes(room), false, 'health exposes no room ids');
    assert.equal(JSON.stringify(status.data.voice).includes(owner.id), false, 'health exposes no user ids');
    assert.equal((await fetch(`${baseA}/internal/voice-health`)).status, 404,
      'the health snapshot is private');
    assert.equal((await fetch(`${baseA}/internal/voice-health`, {
      headers: { 'x-cove-bus': SECRET, 'fly-client-ip': '192.0.2.1' },
    })).status, 404, 'the public proxy cannot read the private snapshot');

    // A real server with a duplicate live entry and a dead COVE_PEERS entry:
    // the duplicate counts once, the dead entry is a failure, and the peer
    // check exits non-zero until COVE_PEERS is fixed.
    const stalePort = await freePort();
    let deadPort = await freePort();
    while (deadPort === stalePort) deadPort = await freePort();
    stale = await startPeer(
      stalePort,
      `http://127.0.0.1:${stalePort},http://127.0.0.1:${stalePort},http://127.0.0.1:${deadPort}`,
    );
    const staleStatus = await apiFetch(stale.base, '/api/status');
    assert.equal(staleStatus.status, 200);
    assert.equal(staleStatus.data.peerNetwork?.enabled, true, 'the stale peer network is on');
    assert.equal(staleStatus.data.peerNetwork?.configured, 3, 'all configured peer entries are counted');
    assert.equal(staleStatus.data.peerNetwork?.answered, 1, 'a duplicate live address counts once');
    assert.equal(staleStatus.data.peerNetwork?.failed, 2, 'the duplicate and dead entries are not answered');
    assert.equal(
      JSON.stringify(staleStatus.data.peerNetwork).includes('127.0.0.1'),
      false,
      'peer health exposes no addresses',
    );
    const staleCheck = await checkPeers({
      base: stale.base,
      attempts: 1,
      delayMs: 0,
      log: () => {},
    });
    assert.equal(staleCheck.ok, false, 'the stale peer check fails');
    assert.deepEqual(staleCheck.problems, ['2 of 3 configured peers did not answer.']);
  } finally {
    ownerSocket?.ws.close();
    memberSocket?.ws.close();
    if (guildId && a?.child.exitCode === null) {
      await apiFetch(baseA, `/api/guilds/${guildId}`, { method: 'DELETE', cookie: owner.cookie }).catch(() => undefined);
    }
    await stopPeer(stale).catch(() => undefined);
    await stopPeer(b).catch(() => undefined);
    await stopPeer(a).catch(() => undefined);
    await proxy.close();
  }
}
