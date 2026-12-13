// Regression checks for the presence and message ordering rules.
// Run with: npm run check:regressions
import test from 'node:test';
import assert from 'node:assert/strict';
import { lastSeenLabel, nextLastSeen, nextPresence } from '../../src/lib/presence.ts';
import {
  collectBackfill,
  mergeInTimeOrder,
  withOrderedMessage,
} from '../../src/lib/messageOrder.ts';
import { buildMentionSet } from '../../src/lib/mentions.ts';
import { mergeDmList, touchDmList } from '../../src/lib/dmList.ts';
import { roleEventTouchesMe } from '../../src/lib/roleEvent.ts';

test('a role change for me refreshes access', () => {
  assert.equal(roleEventTouchesMe({ roleChange: true, userId: 'me' }, 'me'), true);
});

test('a role change for another member costs no access read', () => {
  assert.equal(roleEventTouchesMe({ roleChange: true, userId: 'them' }, 'me'), false);
});

test('a role edit with no member affects everyone', () => {
  assert.equal(roleEventTouchesMe({ roleChange: true }, 'me'), true);
});

test('a join or kick is not a role change', () => {
  assert.equal(roleEventTouchesMe({}, 'me'), false);
});

test('a presence answer older than the one shown is ignored', () => {
  const now = 1_000_000;
  assert.equal(nextPresence(now, 'offline', now - 60_000, now + 10), null);
});

test('a newer presence answer wins', () => {
  const now = 1_000_000;
  assert.deepEqual(nextPresence(now - 5_000, 'online', now, now), { status: 'online', at: now });
});

test('an answer with no time counts as received now', () => {
  const now = 1_000_000;
  assert.deepEqual(nextPresence(0, 'idle', undefined, now), { status: 'idle', at: now });
});

test('invisible reads as offline', () => {
  const now = 1_000_000;
  assert.deepEqual(nextPresence(0, 'invisible', now, now), { status: 'offline', at: now });
});

test('a late message is placed by its time', () => {
  const list = [{ id: 'new', createdAt: 2_000 }];
  const next = withOrderedMessage(list, { id: 'old', createdAt: 1_000 });
  assert.deepEqual(next.map((one) => one.id), ['old', 'new']);
});

test('a message with a known id replaces it, and is not added twice', () => {
  const list = [
    { id: 'a', createdAt: 1_000, content: 'old' },
    { id: 'b', createdAt: 2_000, content: 'keep' },
  ];
  const next = withOrderedMessage(list, { id: 'a', createdAt: 1_000, content: 'new' });
  assert.equal(next.length, 2);
  assert.equal(next[0].content, 'new');
});

test('a reconnect merge keeps time order and drops repeats', () => {
  const current = [
    { id: 'a', createdAt: 1_000 },
    { id: 'b', createdAt: 2_000 },
  ];
  const page = [
    { id: 'b', createdAt: 2_000 },
    { id: 'c', createdAt: 3_000 },
  ];
  const next = mergeInTimeOrder(current, page);
  assert.deepEqual(next.map((one) => one.id), ['a', 'b', 'c']);
});

test('going offline keeps the last seen time, going invisible clears it', () => {
  const at = 5_000;
  const online = nextLastSeen({}, 'u1', 'online', 'online', at);
  assert.equal(online.u1, at);
  const offline = nextLastSeen(online, 'u1', 'offline', 'offline', at + 1_000);
  assert.equal(offline.u1, at);
  const hidden = nextLastSeen(offline, 'u1', 'invisible', 'offline', at + 2_000);
  assert.equal(hidden.u1, undefined);
});

test('the reconnect walk stops when a page overlaps the screen', async () => {
  const calls = [];
  const pages = [
    [{ id: 'd', createdAt: 40 }],
    [{ id: 'a', createdAt: 10 }],
  ];
  const all = await collectBackfill(
    { messages: [{ id: 'f', createdAt: 60 }], hasMore: true },
    35,
    async (before) => {
      calls.push(before);
      const messages = pages.shift() ?? [];
      return { messages, hasMore: pages.length > 0 };
    },
  );
  assert.deepEqual(calls, [60, 40]);
  assert.deepEqual(all.map((one) => one.id), ['a', 'd', 'f']);
});

test('the reconnect walk stops at twelve pages', async () => {
  let calls = 0;
  const all = await collectBackfill(
    { messages: [{ id: 'n', createdAt: 1_000 }], hasMore: true },
    0,
    async (before) => {
      calls += 1;
      return { messages: [{ id: `p${calls}`, createdAt: before - 1 }], hasMore: true };
    },
  );
  assert.equal(calls, 11);
  assert.equal(all.length, 12);
});

test('mention names are built once from roles, members and a peer', () => {
  const names = buildMentionSet(
    [{ name: 'Moderator' }],
    [{ displayName: 'Riley', username: 'riley' }, { displayName: 'Sam', username: null }],
    { displayName: 'Alex', username: 'alex' },
  );
  assert.deepEqual(
    [...names].sort(),
    ['alex', 'moderator', 'riley', 'sam'].sort(),
  );
});

test('a DM list merge keeps a conversation the server answer missed', () => {
  const peer = (id) => ({ id, displayName: id, username: id });
  const current = [
    { dm: { id: 'new', peer: peer('new') }, unread: 1 },
    { dm: { id: 'old', peer: peer('old') }, unread: 0 },
  ];
  const incoming = [
    { dm: { id: 'old', peer: peer('old') }, unread: 2 },
    { dm: { id: 'other', peer: peer('other') }, unread: 0 },
  ];
  const merged = mergeDmList(current, incoming, new Set(['new']));
  assert.deepEqual(merged.map((entry) => entry.dm.id), ['new', 'old', 'other']);
  assert.equal(merged.find((entry) => entry.dm.id === 'old').unread, 2);
  // A conversation the server has removed (a block, for example) must not
  // stay on the list for the rest of the session.
  assert.deepEqual(mergeDmList(current, [], new Set()), []);
  assert.deepEqual(
    mergeDmList(current, [], new Set(['new'])).map((entry) => entry.dm.id),
    ['new'],
  );
});

test('a new DM message moves that row to the top without a refetch', () => {
  const entries = ['a', 'b', 'c'].map((id) => ({
    dm: { id, peer: { id, displayName: id, username: id } },
    unread: 0,
  }));
  assert.deepEqual(touchDmList(entries, 'c').map((entry) => entry.dm.id), ['c', 'a', 'b']);
  assert.equal(touchDmList(entries, 'missing'), entries);
});

test('the last seen label stays short and honest', () => {
  const now = 100 * 24 * 60 * 60_000;
  assert.equal(lastSeenLabel(undefined, now), null);
  assert.equal(lastSeenLabel(now - 5_000, now), 'Last seen just now');
  assert.equal(lastSeenLabel(now - 5 * 60_000, now), 'Last seen 5 min ago');
  assert.equal(lastSeenLabel(now - 3 * 60 * 60_000, now), 'Last seen 3 h ago');
  assert.equal(lastSeenLabel(now - 2 * 24 * 60 * 60_000, now), 'Last seen 2 days ago');
});
