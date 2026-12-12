// A peer is down for 2.5 seconds, longer than the third attempt. The bus must
// keep the event, wake when the peer answers a real call, and deliver one copy
// before the five second retry timer.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

test('a short outage keeps the event and wakes it once', async () => {
  process.env.COVE_BUS_SECRET = 'regression-secret-0123456789abcdef';

  const seenIds = [];
  let accepted = 0;
  let acceptedAt = 0;
  let started = 0;

  const server = http.createServer((req, res) => {
    const up = Date.now() - started >= 2_500;
    if (req.url === '/internal/bus') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        seenIds.push(JSON.parse(raw).eventId);
        if (up) {
          accepted += 1;
          acceptedAt = Date.now();
        }
      });
    }
    if (up && req.url === '/internal/online') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ userIds: [] }));
      return;
    }
    res.statusCode = up ? 204 : 503;
    res.end();
  });
  // A free port, so a second test run never fights the first one.
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  process.env.COVE_PEERS = `http://127.0.0.1:${port}`;

  started = Date.now();
  const bus = await import('../../server/bus.mjs');
  bus.forwardEvent(['u1'], { type: 'message:create', message: { id: 'm1' } });
  // A live app asks every few seconds who is online. That answer wakes the queue.
  const poll = setInterval(() => void bus.remoteOnlineIds(), 150);
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  clearInterval(poll);
  server.close();

  const stats = bus.busStats();
  assert.equal(accepted, 1, 'the peer accepts one copy');
  assert.equal(new Set(seenIds).size, 1, 'a retry keeps the event id');
  assert.ok(seenIds.length >= 3, 'the event was posted before and after the outage');
  assert.ok(stats.retried >= 2, 'the event was retried');
  assert.ok(acceptedAt - started >= 2_500, 'the copy arrived after the peer came back');
  assert.ok(acceptedAt - started < 4_000, 'the wake beat the five second retry timer');
  assert.equal(stats.failed, 0, 'nothing was given up');
});
