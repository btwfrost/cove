// Local staging voice fixture. It serves two fake Fly machines over HTTP and
// WebSocket, and it also acts as the fake flyctl when run as a script.
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { STAGING_APP } from './staging-voice-core.mjs';

export const FIXTURE_CHANNEL = '22222222-2222-2222-2222-222222222222';
export const FIXTURE_SECRET = 'local-staging-bus-secret';
const FIXTURE_ENV = 'COVE_STAGING_FIXTURE';

export function fixtureFlyEnv(ports, remotePort, extra = {}) {
  return { [FIXTURE_ENV]: JSON.stringify({ ports, remotePort, ...extra }) };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isAuthed(req, cookie) {
  return String(req.headers.cookie ?? '').split(/;\s*/).includes(`cove_session=${cookie}`);
}

function membersIn(bus) {
  return bus.members.filter((entry) => entry.channelId === FIXTURE_CHANNEL);
}

function dropMember(bus, userId) {
  bus.members = bus.members.filter(
    (entry) => !(entry.channelId === FIXTURE_CHANNEL && entry.userId === userId),
  );
}

function sendOthers(bus, senderId, message) {
  const text = JSON.stringify(message);
  for (const [id, peer] of bus.sockets) {
    if (id !== senderId && peer.readyState === 1) peer.send(text);
  }
}

async function startPublic() {
  const server = http.createServer((_req, res) => json(res, 404, { error: 'hidden' }));
  return { server, wss: null, port: await listen(server) };
}

async function startMachine({ bus, user, cookie, closeOnJoin = false, silentReady = false, rejectSocket = false, ignoreJoin = false, dropRtc = false, ignoreLeave = false }) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/internal/health') {
      if (req.headers['x-cove-bus'] === FIXTURE_SECRET) json(res, 200, { ok: true });
      else json(res, 404, { error: 'hidden' });
      return;
    }
    if (pathname === '/internal/voice') {
      if (req.headers['x-cove-bus'] !== FIXTURE_SECRET) json(res, 404, { error: 'hidden' });
      else json(res, 200, { members: membersIn(bus) });
      return;
    }
    if (!isAuthed(req, cookie)) return json(res, 401, { error: 'auth' });
    if (pathname === '/api/me') return json(res, 200, { user: { id: user.id, username: user.username } });
    if (pathname === '/api/bootstrap') {
      return json(res, 200, {
        guilds: [{ name: 'Staging Voice Local', channels: [{ id: FIXTURE_CHANNEL, type: 'voice' }] }],
      });
    }
    if (pathname === '/api/admin/audit') return json(res, 403, { error: 'forbidden' });
    json(res, 404, { error: 'not found' });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    if (!req.url?.startsWith('/ws') || !isAuthed(req, cookie)) {
      socket.close(4401, 'auth');
      return;
    }
    if (rejectSocket) {
      socket.close(4401, 'auth');
      return;
    }
    bus.sockets.set(user.id, socket);
    if (!silentReady) socket.send(JSON.stringify({ type: 'ready' }));
    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (closeOnJoin && message.type === 'voice:join') {
        socket.close(4401, 'closed');
        return;
      }
      if (ignoreJoin && message.type === 'voice:join') return;
      if (dropRtc && message.type === 'rtc') return;
      if (ignoreLeave && message.type === 'voice:leave') return;
      if (message.channelId !== FIXTURE_CHANNEL) return;
      if (message.type === 'voice:join') {
        const peers = membersIn(bus).filter((entry) => entry.userId !== user.id).map((entry) => entry.userId);
        dropMember(bus, user.id);
        bus.members.push({ channelId: FIXTURE_CHANNEL, userId: user.id });
        socket.send(JSON.stringify({ type: 'voice:joined', channelId: FIXTURE_CHANNEL, peers }));
        sendOthers(bus, user.id, { type: 'voice:join', userId: user.id, channelId: FIXTURE_CHANNEL });
      } else if (message.type === 'rtc') {
        const target = bus.sockets.get(message.to);
        if (target?.readyState === 1) {
          target.send(JSON.stringify({
            type: 'rtc',
            from: user.id,
            channelId: FIXTURE_CHANNEL,
            data: message.data,
          }));
        }
      } else if (message.type === 'voice:leave') {
        dropMember(bus, user.id);
        socket.send(JSON.stringify({ type: 'voice:leave', userId: user.id, channelId: FIXTURE_CHANNEL }));
        sendOthers(bus, user.id, { type: 'voice:leave', userId: user.id, channelId: FIXTURE_CHANNEL });
      }
    });
    socket.on('close', () => {
      if (bus.sockets.get(user.id) === socket) bus.sockets.delete(user.id);
      dropMember(bus, user.id);
    });
  });
  return { server, wss, port: await listen(server) };
}

const closeServer = async ({ server, wss }) => {
  for (const client of wss?.clients ?? []) client.terminate();
  if (wss) await new Promise((resolve) => wss.close(() => resolve()));
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
};

export async function startStagingFixture(options = {}) {
  const bus = { members: [], sockets: new Map() };
  const publicServer = await startPublic();
  const machineA = await startMachine({ bus, user: { id: 'user-a', username: 'staging_voice_a' }, cookie: 'cookie-a', ...options });
  const machineB = await startMachine({ bus, user: { id: 'user-b', username: 'staging_voice_b' }, cookie: 'cookie-b', ...options });
  return {
    publicBase: `http://127.0.0.1:${publicServer.port}`,
    flyEnv: (remotePort, extra = {}) => fixtureFlyEnv({ aaaaaaaaaa: machineA.port, bbbbbbbbbb: machineB.port }, remotePort, extra),
    close: async () => {
      await closeServer(publicServer);
      await closeServer(machineA);
      await closeServer(machineB);
    },
  };
}

// Fake flyctl: `machines list` returns two usable machines plus decoys;
// `proxy` forwards a local port to the matching fixture machine.
async function runFakeFly() {
  const args = process.argv.slice(2);
  const fixture = JSON.parse(process.env[FIXTURE_ENV] ?? '{}');
  if (args[0] === 'machines' && args[1] === 'list') {
    process.stdout.write(JSON.stringify(fixture.machines ?? [
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'bbbbbbbbbb', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'cccccccccc', state: 'started', image_ref: { repository: 'other-app' } },
      { id: 'dddddddddd', state: 'stopped', image_ref: { repository: STAGING_APP } },
    ]));
    process.exit(0);
  }
  if (args[0] === 'machine' && args[1] === 'start') {
    if (fixture.failStart) process.exit(1);
    process.exit(0);
  }
  if (args[0] === 'ssh' && args[1] === 'console') {
    const command = String(args[args.indexOf('-C') + 1] ?? '');
    if (command.includes('printenv COVE_BUS_SECRET')) {
      if (fixture.failSsh) process.exit(1);
      process.stdout.write(`${fixture.busSecret ?? FIXTURE_SECRET}\n`);
      process.exit(0);
    }
    if (command.includes('cove-staging-clean.mjs')) {
      if (fixture.failCleanSsh) process.exit(1);
      process.stdout.write(`${JSON.stringify(fixture.cleanResult ?? { before: { users: 0, guilds: 0 }, deleted: { users: 0, guilds: 0 }, after: { users: 0, guilds: 0 } })}\n`);
      process.exit(0);
    }
    if (command.includes('cove-staging-count.mjs')) {
      if (fixture.failCountSsh) process.exit(1);
      process.stdout.write(`${JSON.stringify(fixture.countResult ?? { users: 0, guilds: 0 })}\n`);
      process.exit(0);
    }
    process.exit(2);
  }
  if (args[0] !== 'proxy') process.exit(2);
  const [local, remote] = String(args[1] ?? '').split(':').map(Number);
  const id = /^([a-f0-9]{10,20})\.vm\./.exec(String(args[2] ?? ''))?.[1];
  if (args[3] !== '-a' || args[4] !== STAGING_APP || remote !== fixture.remotePort || !fixture.ports?.[id]) {
    process.exit(2);
  }
  const upstream = Number(fixture.ports[id]);
  const server = net.createServer((client) => {
    const target = net.connect(upstream, '127.0.0.1');
    client.pipe(target);
    target.pipe(client);
    client.on('error', () => target.destroy());
    target.on('error', () => client.destroy());
    client.on('close', () => target.destroy());
    target.on('close', () => client.destroy());
  });
  server.on('error', () => process.exit(3));
  server.listen(local, '127.0.0.1');
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 100).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runFakeFly();
}
