// Unit checks for SFU config parsing and HS256 token minting.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mintSfuToken,
  sfuConfig,
  sfuPublishPolicy,
  verifySfuToken,
} from '../../server/sfu.mjs';

const SECRET = 'unit-test-secret-0123456789abcdef';
const config = { enabled: true, url: 'https://sfu.example.com', apiKey: 'unit-key', apiSecret: SECRET };

test('SFU config stays off when any setting is missing or the secret is short', () => {
  assert.equal(sfuConfig({}).enabled, false);
  assert.equal(sfuConfig({ SFU_URL: 'https://sfu.example.com' }).enabled, false);
  assert.equal(
    sfuConfig({ SFU_URL: 'https://sfu.example.com', SFU_API_KEY: 'key', SFU_API_SECRET: 'short' })
      .enabled,
    false,
  );
  assert.deepEqual(
    sfuConfig({
      SFU_URL: 'https://sfu.example.com/',
      SFU_API_KEY: 'key',
      SFU_API_SECRET: SECRET,
    }),
    { enabled: true, url: 'https://sfu.example.com', apiKey: 'key', apiSecret: SECRET },
  );
});

test('minting needs an enabled config', () => {
  assert.equal(
    mintSfuToken({
      userId: 'u1',
      displayName: 'User One',
      room: 'channel:c1',
      canPublish: true,
      config: { enabled: false },
    }),
    null,
  );
});

test('minted tokens carry the grant and verify only with the right secret', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const minted = mintSfuToken({
    userId: 'u1',
    displayName: 'User One',
    room: 'channel:c1',
    canPublish: false,
    metadata: { role: 'listener' },
    now,
    ttlSeconds: 600,
    config,
  });
  assert.equal(minted.url, 'https://sfu.example.com');
  assert.equal(minted.room, 'channel:c1');
  assert.equal(minted.canPublish, false);
  assert.equal(minted.expiresAt, Math.floor(now / 1000 + 600) * 1000);
  assert.equal(minted.token.split('.').length, 3);
  const claims = verifySfuToken(minted.token, SECRET, now);
  assert.equal(claims.iss, 'unit-key');
  assert.equal(claims.sub, 'u1');
  assert.equal(claims.name, 'User One');
  assert.equal(claims.video.room, 'channel:c1');
  assert.equal(claims.video.roomJoin, true);
  assert.equal(claims.video.canPublish, false);
  assert.equal(claims.video.canSubscribe, true);
  assert.equal(JSON.parse(claims.metadata).role, 'listener');
  assert.equal(claims.exp - claims.iat, 600);
  assert.equal(verifySfuToken(minted.token, 'wrong-secret-0123456789abcdef', now), null);
  assert.equal(verifySfuToken(`${minted.token}x`, SECRET, now), null);
  assert.equal(verifySfuToken('not.a.token', SECRET, now), null);
  assert.equal(verifySfuToken(minted.token, SECRET, now + 601_000), null, 'expired tokens fail');
});

test('publish policy follows voice access and stage speaker seats', () => {
  assert.equal(sfuPublishPolicy({ channelType: 'voice', seats: [], userId: 'u1' }), true);
  assert.equal(sfuPublishPolicy({ channelType: 'text', seats: [], userId: 'u1' }), false);
  const seats = [
    { userId: 'speaker-1', stageRole: 'speaker' },
    { userId: 'listener-1', stageRole: 'listener' },
  ];
  assert.equal(sfuPublishPolicy({ channelType: 'stage', seats, userId: 'speaker-1' }), true);
  assert.equal(sfuPublishPolicy({ channelType: 'stage', seats, userId: 'listener-1' }), false);
  assert.equal(
    sfuPublishPolicy({ channelType: 'stage', seats: [], userId: 'anyone' }),
    false,
    'an empty stage does not grant publish before a seat exists',
  );
  const overCap = Array.from({ length: 9 }, (_, index) => ({
    userId: `speaker-${index}`,
    stageRole: 'speaker',
  }));
  assert.equal(
    sfuPublishPolicy({ channelType: 'stage', seats: overCap, userId: 'speaker-0' }),
    false,
    'more speakers than the cap never grants publish',
  );
});

test('token lifetime is clamped between 30 seconds and one day', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const short = mintSfuToken({
    userId: 'u1',
    displayName: 'User One',
    room: 'channel:c1',
    canPublish: true,
    now,
    ttlSeconds: 1,
    config,
  });
  assert.equal(Math.floor(short.expiresAt / 1000) - Math.floor(now / 1000), 30);
  const long = mintSfuToken({
    userId: 'u1',
    displayName: 'User One',
    room: 'channel:c1',
    canPublish: true,
    now,
    ttlSeconds: 999_999,
    config,
  });
  assert.equal(Math.floor(long.expiresAt / 1000) - Math.floor(now / 1000), 24 * 3600);
});
