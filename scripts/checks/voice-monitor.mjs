// Pure checks for the private per-machine voice drift comparison.
import test from 'node:test';
import assert from 'node:assert/strict';

// The monitor imports the app's database module but these checks do not use it.
process.env.DATABASE_URL ||= 'postgres://postgres:test@127.0.0.1:55433/postgres';
const { createVoiceDriftTracker } = await import('../../server/voiceMonitor.mjs');

const sample = (machineId, members, onlineIds) => ({ machineId, members, onlineIds });
const seat = (channelId, userId) => ({ channelId, userId });

test('sharded rooms are not drift when every seat has its own local socket', () => {
  const track = createVoiceDriftTracker({ confirmMs: 100 });
  const local = sample('a', [seat('room', 'alice')], ['alice']);
  const peer = sample('b', [seat('room', 'bob'), seat('other', 'carol')], ['bob', 'carol']);
  assert.deepEqual(track(local, { expected: 1, snapshots: [peer] }, 0), {
    state: 'clear', staleSeats: 0,
  });
});

test('a seat needs two complete checks before a drift warning', () => {
  const track = createVoiceDriftTracker({ confirmMs: 100 });
  const local = sample('a', [], []);
  const peer = sample('b', [seat('private-room', 'private-user')], []);
  assert.equal(track(local, { expected: 1, snapshots: [peer] }, 0).state, 'clear');
  const result = track(local, { expected: 1, snapshots: [peer] }, 100);
  assert.deepEqual(result, { state: 'drift', staleSeats: 1 });
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(track(local, { expected: 1, snapshots: [sample('b', [], [])] }, 200).state, 'clear');
});

test('a missing or ambiguous peer answer stays unknown and resets confirmation', () => {
  const track = createVoiceDriftTracker({ confirmMs: 100 });
  const local = sample('a', [], []);
  const peer = sample('b', [seat('room', 'user')], []);
  assert.equal(track(local, { expected: 1, snapshots: [peer] }, 0).state, 'clear');
  assert.equal(track(local, { expected: 1, snapshots: [null] }, 200).state, 'unknown');
  assert.equal(track(local, { expected: 1, snapshots: [peer] }, 300).state, 'clear');
  assert.equal(track(local, { expected: 1, snapshots: [local] }, 500).state, 'unknown');
  assert.equal(track(local, { expected: 2, snapshots: [peer, peer] }, 600).state, 'unknown');
});
