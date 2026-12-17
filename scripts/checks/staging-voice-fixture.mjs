// Local HTTP and WebSocket fixture for the staging voice end-to-end test.
import http from 'node:http';
import { WebSocketServer } from 'ws';

export const FIXTURE_CHANNEL = '22222222-2222-2222-2222-222222222222';
export const FIXTURE_SECRET = 'local-staging-bus-secret';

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

async function startPublic() {
  const server = http.createServer((_req, res) => json(res, 404, { error: 'hidden' }));
  return { server, wss: null, port: await listen(server) };
}

async function startMachine({ bus, user, cookie }) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/internal/health') {
      if (req.headers['x-cove-bus'] === FIXTURE_SECRET) json(res, 200, { ok: true });
      else json(res, 404, { error: 'hidden' });
      return;
    }
    if (pathname === '/internal/voice') {
      if (req.headers['x-cove-bus'] !== FIXTURE_SECRET) {
        json(res, 404, { error: 'hidden' });
        return;
      }
      json(res, 200, { members: bus.members.filter((entry) => entry.channelId === FIXTURE_CHANNEL) });
      return;
    }
    if (!isAuthed(req, cookie)) {
      json(res, 401, { error: 'auth' });
      return;
    }
    if (pathname === '/api/me') {
      json(res, 200, { user: { id: user.id, username: user.username } });
      return;
    }
    if (pathname === '/api/bootstrap') {
      json(res, 200, {
        guilds: [{ name: 'Staging Voice Local', channels: [{ id: FIXTURE_CHANNEL, type: 'voice' }] }],
      });
      return;
    }
    if (pathname === '/api/admin/audit') {
      json(res, 403, { error: 'forbidden' });
      return;
    }
    json(res, 404, { error: 'not found' });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    if (!req.url?.startsWith('/ws') || !isAuthed(req, cookie)) {
      socket.close(4401, 'auth');
      return;
    }
    bus.sockets.set(user.id, socket);
    socket.send(JSON.stringify({ type: 'ready' }));
    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.type === 'voice:join' && message.channelId === FIXTURE_CHANNEL) {
        const peers = bus.members
          .filter((entry) => entry.channelId === FIXTURE_CHANNEL && entry.userId !== user.id)
          .map((entry) => entry.userId);
        bus.members = bus.members.filter(
          (entry) => !(entry.channelId === FIXTURE_CHANNEL && entry.userId === user.id),
        );
        bus.members.push({ channelId: FIXTURE_CHANNEL, userId: user.id });
        socket.send(JSON.stringify({ type: 'voice:joined', channelId: FIXTURE_CHANNEL, peers }));
        for (const [id, peer] of bus.sockets) {
          if (id !== user.id && peer.readyState === 1) {
            peer.send(JSON.stringify({ type: 'voice:join', userId: user.id, channelId: FIXTURE_CHANNEL }));
          }
        }
      } else if (message.type === 'rtc' && message.channelId === FIXTURE_CHANNEL) {
        const target = bus.sockets.get(message.to);
        if (target?.readyState === 1) {
          target.send(JSON.stringify({
            type: 'rtc',
            from: user.id,
            channelId: FIXTURE_CHANNEL,
            data: message.data,
          }));
        }
      } else if (message.type === 'voice:leave' && message.channelId === FIXTURE_CHANNEL) {
        bus.members = bus.members.filter(
          (entry) => !(entry.channelId === FIXTURE_CHANNEL && entry.userId === user.id),
        );
        socket.send(JSON.stringify({ type: 'voice:leave', userId: user.id, channelId: FIXTURE_CHANNEL }));
        for (const [id, peer] of bus.sockets) {
          if (id !== user.id && peer.readyState === 1) {
            peer.send(JSON.stringify({ type: 'voice:leave', userId: user.id, channelId: FIXTURE_CHANNEL }));
          }
        }
      }
    });
    socket.on('close', () => {
      if (bus.sockets.get(user.id) === socket) bus.sockets.delete(user.id);
      bus.members = bus.members.filter(
        (entry) => !(entry.channelId === FIXTURE_CHANNEL && entry.userId === user.id),
      );
    });
  });
  return { server, wss, port: await listen(server) };
}

async function closeServer({ server, wss }) {
  for (const client of wss?.clients ?? []) client.terminate();
  if (wss) await new Promise((resolve) => wss.close(() => resolve()));
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

export async function startStagingFixture() {
  const bus = { members: [], sockets: new Map() };
  const publicServer = await startPublic();
  const machineA = await startMachine({
    bus,
    user: { id: 'user-a', username: 'staging_voice_a' },
    cookie: 'cookie-a',
  });
  const machineB = await startMachine({
    bus,
    user: { id: 'user-b', username: 'staging_voice_b' },
    cookie: 'cookie-b',
  });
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
