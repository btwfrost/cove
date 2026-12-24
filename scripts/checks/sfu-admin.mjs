// Unit checks for SFU regional config, DM flag, page CSP sources and the
// LiveKit server API client.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  sfuAdminToken,
  sfuConfig,
  sfuConfigs,
  sfuDmEnabled,
  verifySfuToken,
} from '../../server/sfu.mjs';
import http from 'node:http';
import {
  deleteSfuRoom,
  removeSfuParticipant,
  sfuRpc,
  sfuServerApiEnabled,
  updateSfuParticipant,
} from '../../server/sfuAdmin.mjs';

const SECRET = 'unit-admin-secret-0123456789abcdef';
const ENV = { NODE_ENV: 'test' };

test('regional SFU settings pick the local Fly region and fall back to shared names', () => {
  const env = {
    SFU_URL: 'https://shared.example/',
    SFU_API_KEY: 'shared-key',
    SFU_API_SECRET: SECRET,
    SFU_URL_IAD: 'https://iad.example/',
    SFU_API_KEY_IAD: 'iad-key',
    SFU_URL_SJC: 'https://sjc.example',
    SFU_API_SECRET_SJC: 'regional-secret-0123456789abcdef',
    FLY_REGION: 'iad',
  };
  const local = sfuConfig(env);
  assert.deepEqual(local, {
    enabled: true,
    url: 'https://iad.example',
    apiKey: 'iad-key',
    apiSecret: SECRET,
  });
  assert.equal(sfuConfig(env, 'sjc').apiKey, 'shared-key');
  assert.equal(sfuConfig(env, 'sjc').apiSecret, 'regional-secret-0123456789abcdef');
  assert.equal(sfuConfig(env, 'lhr').url, 'https://shared.example');
  const all = sfuConfigs(env);
  assert.deepEqual(
    all.map((entry) => entry.url).sort(),
    ['https://iad.example', 'https://shared.example', 'https://sjc.example'],
  );
  // A region that resolves to the shared URL, key and secret is returned once.
  assert.equal(
    sfuConfigs({ ...env, SFU_API_KEY_IAD: '', SFU_URL_IAD: 'https://shared.example' }).length,
    2,
  );
  // A regional key/secret override alone still uses the shared URL.
  const partial = sfuConfigs({
    SFU_URL: 'https://shared.example',
    SFU_API_KEY_IAD: 'iad-key',
    SFU_API_SECRET_IAD: SECRET,
    FLY_REGION: 'iad',
  });
  assert.equal(partial.length, 1);
  assert.equal(partial[0].url, 'https://shared.example');
  assert.equal(partial[0].apiKey, 'iad-key');
});

test('SFU_DM is enabled only by SFU_DM=1', () => {
  assert.equal(sfuDmEnabled({ SFU_DM: '1' }), true);
  assert.equal(sfuDmEnabled({ SFU_DM: ' 1 ' }), true);
  assert.equal(sfuDmEnabled({ SFU_DM: 'true' }), false);
  assert.equal(sfuDmEnabled({}), false);
});

test('server API token carries a room admin or room create grant', () => {
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  const config = { apiKey: 'unit-key', apiSecret: SECRET };
  const token = sfuAdminToken(config, { roomAdmin: true, room: 'channel:c1' }, now);
  const claims = verifySfuToken(token, SECRET, now);
  assert.equal(claims.iss, 'unit-key');
  assert.deepEqual(claims.video, { roomAdmin: true, room: 'channel:c1' });
  assert.equal(claims.exp - claims.iat, 600);
  const deleteToken = sfuAdminToken(config, { roomCreate: true }, now);
  assert.deepEqual(verifySfuToken(deleteToken, SECRET, now).video, { roomCreate: true });
  assert.equal(verifySfuToken(token, 'wrong-secret-0123456789abcdef', now), null);
});

test('SFU server API calls send Twirp JSON with a Bearer token and never reject', async () => {
  const config = { enabled: true, url: 'wss://sfu.example/', apiKey: 'unit-key', apiSecret: SECRET };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200 };
  };
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  const result = await sfuRpc(
    config,
    'UpdateParticipant',
    {
      room: 'channel:c1',
      identity: 'u1',
      permission: { canSubscribe: true, canPublish: false, canPublishData: false },
    },
    { now, fetchImpl, env: ENV },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://sfu.example/twirp/livekit.RoomService/UpdateParticipant');
  assert.equal(calls[0].options.method, 'POST');
  assert.match(calls[0].options.headers.authorization, /^Bearer /);
  const token = calls[0].options.headers.authorization.slice(7);
  const claims = verifySfuToken(token, SECRET, now);
  assert.deepEqual(claims.video, { roomAdmin: true, room: 'channel:c1' });
  assert.equal(JSON.parse(calls[0].options.body).permission.canPublish, false);

  // ws URLs become http, and an already-gone participant counts as done.
  const gone = await sfuRpc(
    { ...config, url: 'ws://127.0.0.1:7880' },
    'RemoveParticipant',
    { room: 'channel:c1', identity: 'u1' },
    { now, env: ENV, fetchImpl: async (url) => ({ ok: false, status: url.startsWith('http://') ? 404 : 500 }) },
  );
  assert.equal(gone.ok, true);
  assert.equal(gone.status, 404);
  // A room that is already gone counts as deleted.
  const goneRoom = await sfuRpc(
    config,
    'DeleteRoom',
    { room: 'channel:c1' },
    { now, env: ENV, fetchImpl: async () => ({ ok: false, status: 404 }) },
  );
  assert.equal(goneRoom.ok, true);
  const thrown = await sfuRpc(
    config,
    'DeleteRoom',
    { room: 'channel:c1' },
    { now, env: ENV, fetchImpl: async () => { throw new Error('offline'); } },
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.status, 0);
});

test('room admin helpers call Twirp endpoints for every configured SFU', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const saved = {};
  const names = ['SFU_URL', 'SFU_API_KEY', 'SFU_API_SECRET', 'SFU_SERVER_API', 'FLY_REGION', 'NODE_ENV'];
  const regional = Object.keys(process.env).filter((key) => key.startsWith('SFU_URL_'));
  for (const key of [...names, ...regional]) saved[key] = process.env[key];
  for (const key of regional) delete process.env[key];
  try {
    process.env.SFU_URL = `http://127.0.0.1:${port}`;
    process.env.SFU_API_KEY = 'unit-key';
    process.env.SFU_API_SECRET = SECRET;
    process.env.SFU_SERVER_API = 'on';
    process.env.NODE_ENV = 'test';
    delete process.env.FLY_REGION;
    await updateSfuParticipant('c1', 'u1', false);
    await removeSfuParticipant('c1', 'u1');
    await deleteSfuRoom('dm:dm-1');
    await deleteSfuRoom('c2');
    assert.deepEqual(
      seen.map((entry) => entry.url),
      [
        '/twirp/livekit.RoomService/UpdateParticipant',
        '/twirp/livekit.RoomService/RemoveParticipant',
        '/twirp/livekit.RoomService/DeleteRoom',
        '/twirp/livekit.RoomService/DeleteRoom',
      ],
    );
    assert.deepEqual(seen[0].body, {
      room: 'channel:c1',
      identity: 'u1',
      permission: { canSubscribe: true, canPublish: false, canPublishData: false },
    });
    assert.deepEqual(seen[1].body, { room: 'channel:c1', identity: 'u1' });
    assert.deepEqual(seen[2].body, { room: 'dm:dm-1' });
    assert.deepEqual(seen[3].body, { room: 'channel:c2' });
    const claims = verifySfuToken(seen[0].authorization.slice(7), SECRET);
    assert.ok(claims);
    assert.deepEqual(claims.video, { roomAdmin: true, room: 'channel:c1' });
    assert.deepEqual(verifySfuToken(seen[2].authorization.slice(7), SECRET).video, {
      roomCreate: true,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('SFU server API can be switched off for tests and read-only setups', async () => {
  assert.equal(sfuServerApiEnabled({}), true);
  assert.equal(sfuServerApiEnabled({ SFU_SERVER_API: 'off' }), false);
  assert.equal(sfuServerApiEnabled({ SFU_SERVER_API: '0' }), false);
  const config = { enabled: true, url: 'https://sfu.example', apiKey: 'k', apiSecret: SECRET };
  let called = false;
  const result = await sfuRpc(
    config,
    'DeleteRoom',
    { room: 'channel:c1' },
    { env: { ...ENV, SFU_SERVER_API: 'off' }, fetchImpl: async () => { called = true; return { ok: true, status: 200 }; } },
  );
  assert.equal(result.skipped, true);
  assert.equal(called, false);
});
