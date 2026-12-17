// Local HTTP and WebSocket fixture for two fake Fly machines.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { FIXTURE_CHANNEL, FIXTURE_SECRET } from './staging-voice-constants.mjs';

export { FIXTURE_CHANNEL, FIXTURE_SECRET };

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

async function startMachine({
  bus,
  user,
  cookie,
  closeOnJoin = false,
  silentReady = false,
  rejectSocket = false,
  rejectUpgrade = false,
  ignoreJoin = false,
  dropRtc = false,
  ignoreLeave = false,
}) {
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
  const wss = new WebSocketServer({
    server,
    verifyClient: rejectUpgrade ? () => false : undefined,
  });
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
    ports: { aaaaaaaaaa: machineA.port, bbbbbbbbbb: machineB.port },
    close: async () => {
      await closeServer(publicServer);
      await closeServer(machineA);
      await closeServer(machineB);
    },
  };
}
