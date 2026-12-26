import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sfuConfig, verifySfuWebhook } from '../../server/sfu.mjs';

const SECRET = '0123456789abcdef0123456789abcdef';
const KEY = 'devkey';
const config = { enabled: true, url: 'http://127.0.0.1:7880', apiKey: KEY, apiSecret: SECRET };

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function sign(data, secret = SECRET) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

function webhookToken(body, overrides = {}, secret = SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: KEY,
      nbf: now - 1,
      exp: now + 300,
      sha256: crypto.createHash('sha256').update(body).digest('base64'),
      ...overrides,
    }),
  );
  return `${header}.${payload}.${sign(`${header}.${payload}`, secret)}`;
}

function mockResponse() {
  const out = { status: 0, body: null, headers: {} };
  return {
    out,
    res: {
      setHeader(name, value) {
        out.headers[name.toLowerCase()] = value;
      },
      status(code) {
        out.status = code;
        return this;
      },
      json(value) {
        if (out.status === 0) out.status = 200;
        out.body = value;
        return this;
      },
    },
  };
}

test('LiveKit webhook verification accepts a valid signature and body hash', () => {
  const raw = Buffer.from(JSON.stringify({ event: 'participant_joined', room: { name: 'channel:x' } }));
  const token = webhookToken(raw);
  assert.ok(verifySfuWebhook(raw, token, config));
  assert.ok(verifySfuWebhook(raw, `Bearer ${token}`, config));
  assert.equal(verifySfuWebhook(Buffer.from('{}'), token, config), null);
  assert.equal(verifySfuWebhook(raw, `${token.slice(0, -2)}xx`, config), null);
  assert.equal(verifySfuWebhook(raw, webhookToken(raw, {}, 'wrong-secret-1234567890'), config), null);
  assert.equal(verifySfuWebhook(raw, webhookToken(raw, { iss: 'other-key' }), config), null);
  assert.equal(verifySfuWebhook(raw, webhookToken(raw, { exp: Math.floor(Date.now() / 1000) - 60 }), config), null);
  assert.equal(verifySfuWebhook(raw, webhookToken(raw, { nbf: Math.floor(Date.now() / 1000) + 600 }), config), null);
  assert.equal(verifySfuWebhook(raw, token, { enabled: false }), null);
});

test('SFU webhook route checks config, signature and raw JSON, then cleans up a seat', async (t) => {
  if (!String(process.env.DATABASE_URL ?? '').trim()) {
    t.skip('DATABASE_URL is not set');
    return;
  }
  const { pool } = await import('../../server/db.mjs');
  const { sfuWebhook, resetSfuWebhookSeen } = await import('../../server/routes/sfuWebhook.mjs');
  const { joinRoom, roomMembers } = await import('../../server/rooms.mjs');
  const oldEnv = {
    SFU_URL: process.env.SFU_URL,
    SFU_API_KEY: process.env.SFU_API_KEY,
    SFU_API_SECRET: process.env.SFU_API_SECRET,
  };
  try {
    delete process.env.SFU_URL;
    delete process.env.SFU_API_KEY;
    delete process.env.SFU_API_SECRET;
    resetSfuWebhookSeen();
    let mock = mockResponse();
    await sfuWebhook({ body: Buffer.from('{}'), headers: {} }, mock.res);
    assert.equal(mock.out.status, 503);

    process.env.SFU_URL = 'http://127.0.0.1:7880';
    process.env.SFU_API_KEY = KEY;
    process.env.SFU_API_SECRET = SECRET;
    assert.equal(sfuConfig().enabled, true);

    mock = mockResponse();
    await sfuWebhook({ body: Buffer.from('{}'), headers: { authorization: 'bad' } }, mock.res);
    assert.equal(mock.out.status, 401);

    const badJson = Buffer.from('{bad');
    mock = mockResponse();
    await sfuWebhook({ body: badJson, headers: { authorization: webhookToken(badJson) } }, mock.res);
    assert.equal(mock.out.status, 400);

    const channelId = `sfu-webhook-test-${crypto.randomUUID()}`;
    joinRoom(channelId, 'user-left', { muted: true });
    assert.deepEqual(roomMembers(channelId), ['user-left']);
    const leftBody = Buffer.from(
      JSON.stringify({
        event: 'participant_left',
        id: crypto.randomUUID(),
        room: { name: `channel:${channelId}` },
        participant: { identity: 'user-left' },
      }),
    );
    mock = mockResponse();
    await sfuWebhook(
      { body: leftBody, headers: { authorization: webhookToken(leftBody) } },
      mock.res,
    );
    assert.equal(mock.out.status, 200, JSON.stringify(mock.out));
    assert.deepEqual(mock.out.body, { ok: true });
    assert.deepEqual(roomMembers(channelId), []);

    // A delayed SFU cleanup never evicts a newer seat in the same room.
    const staleChannel = `sfu-webhook-stale-${crypto.randomUUID()}`;
    joinRoom(staleChannel, 'user-rejoined', { muted: true });
    const joinedAt = Date.now();
    const staleLeftBody = Buffer.from(
      JSON.stringify({
        event: 'participant_left',
        id: crypto.randomUUID(),
        room: { name: `channel:${staleChannel}` },
        participant: { identity: 'user-rejoined', joinedAtMs: joinedAt - 60_000 },
      }),
    );
    mock = mockResponse();
    await sfuWebhook(
      { body: staleLeftBody, headers: { authorization: webhookToken(staleLeftBody) } },
      mock.res,
    );
    assert.equal(mock.out.status, 200, JSON.stringify(mock.out));
    assert.deepEqual(roomMembers(staleChannel), ['user-rejoined']);
    const staleFinishedBody = Buffer.from(
      JSON.stringify({
        event: 'room_finished',
        id: crypto.randomUUID(),
        createdAt: Math.floor((joinedAt - 60_000) / 1000),
        room: { name: `channel:${staleChannel}`, creationTimeMs: joinedAt - 120_000 },
      }),
    );
    mock = mockResponse();
    await sfuWebhook(
      { body: staleFinishedBody, headers: { authorization: webhookToken(staleFinishedBody) } },
      mock.res,
    );
    assert.equal(mock.out.status, 200, JSON.stringify(mock.out));
    assert.deepEqual(roomMembers(staleChannel), ['user-rejoined']);

    // A finish webhook for the old room removes a seat that is still in that
    // room, even when the room was created before the participant joined.
    const freshFinishedBody = Buffer.from(
      JSON.stringify({
        event: 'room_finished',
        id: crypto.randomUUID(),
        createdAt: Math.floor(Date.now() / 1000),
        room: { name: `channel:${staleChannel}`, creationTimeMs: joinedAt - 120_000 },
      }),
    );
    mock = mockResponse();
    await sfuWebhook(
      { body: freshFinishedBody, headers: { authorization: webhookToken(freshFinishedBody) } },
      mock.res,
    );
    assert.equal(mock.out.status, 200, JSON.stringify(mock.out));
    assert.deepEqual(roomMembers(staleChannel), []);
  } finally {
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await pool.end().catch(() => undefined);
  }
});
