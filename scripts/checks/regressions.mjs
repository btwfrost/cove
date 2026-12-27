// Regression checks for the presence and message ordering rules.
// Run with: npm run check:regressions
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEGAL_DOCS } from '../../shared/legal.js';
import { lastSeenLabel, nextLastSeen, nextPresence, shownPresence } from '../../src/lib/presence.ts';
import { qualityLevel } from '../../src/lib/callQuality.ts';
import {
  setSoundsEnabled,
  soundsEnabled,
  startRinging,
  stopRinging,
  subscribeSounds,
} from '../../src/lib/sounds.ts';
import {
  collectBackfill,
  mergeInTimeOrder,
  withOrderedMessage,
} from '../../src/lib/messageOrder.ts';
import { buildMentionSet } from '../../src/lib/mentions.ts';
import { mergeDmList, touchDmList } from '../../src/lib/dmList.ts';
import { ChannelLoadGate } from '../../src/lib/loadGate.ts';
import { quotaPercent, quotaState } from './quota-rules.mjs';
import { directNeonUrl } from '../../server/dbUrl.mjs';
import { renewalEmail, renewalReminderDue } from '../../server/renewalEmail.mjs';
import { roleEventTouchesMe } from '../../src/lib/roleEvent.ts';
import { gifCandidates, isGifUrl, MAX_GIF_BYTES, pickGifUrl } from '../../server/gifRules.mjs';
import { fetchGif } from '../../server/gifFetch.mjs';
import { cleanCustomStatus, customStatusOf } from '../../server/customStatus.mjs';
import { helperBotWanted } from '../../server/helperBot.mjs';
import { customStatusLabel } from '../../src/lib/customStatus.ts';
import { checkRegions, regionProblems } from './region-watch.mjs';
import { checkPeers, peerProblems } from './peer-watch.mjs';
import { parseGuardArgs, peerConfigProblems, runPeerGuard } from './peer-guard.mjs';
import { eventView, parseEventInput } from '../../server/events.mjs';
import { splitLink } from '../../src/lib/textRules.ts';
import { gifLink } from '../../src/lib/gifLink.ts';
import { paymentUrl } from '../../src/lib/paymentUrl.ts';
import { parseSearchQuery } from '../../server/searchFilters.mjs';
import { normalizeWords, parseRuleInput, pickMatchingRule, ruleMatches } from '../../server/automod.mjs';
import { cleanChannelTags, cleanForumTag, cleanPostTags, storedTags } from '../../server/forums.mjs';
import { isPrivateAddress, parseMetadata, validatePreviewUrl } from '../../server/linkPreview.mjs';
import {
  dmInviteCodeForPath,
  isStandalonePath,
  modalForPath,
  normalizePath,
  publicPageForPath,
  viewForPath,
} from '../../src/lib/routes.ts';

test('links trim trailing punctuation and unmatched closing brackets', () => {
  assert.deepEqual(splitLink('https://example.com/a.'), { href: 'https://example.com/a', trail: '.' });
  assert.deepEqual(splitLink('https://example.com/a(b)'), {
    href: 'https://example.com/a(b)',
    trail: '',
  });
  assert.deepEqual(splitLink('https://example.com/a(b)).'), {
    href: 'https://example.com/a(b)',
    trail: ').',
  });
  assert.deepEqual(splitLink('https://example.com/a,'), { href: 'https://example.com/a', trail: ',' });
});

test('only HTTPS Giphy GIF links play in messages', () => {
  assert.equal(
    gifLink(' https://media.giphy.com/media/abc/giphy.gif '),
    'https://media.giphy.com/media/abc/giphy.gif',
  );
  assert.equal(gifLink('https://i.giphy.com/abc.gif'), 'https://i.giphy.com/abc.gif');
  assert.equal(gifLink('http://media.giphy.com/abc.gif'), null);
  assert.equal(gifLink('https://evil.example/abc.gif'), null);
  assert.equal(gifLink('https://media.giphy.com.evil.example/abc.gif'), null);
  assert.equal(gifLink('https://media.giphy.com/abc.png'), null);
  assert.equal(gifLink('look https://media.giphy.com/abc.gif'), null);
});

test('payment redirects accept only HTTPS Stripe pages', () => {
  assert.equal(
    paymentUrl('https://checkout.stripe.com/c/pay/cs_test'),
    'https://checkout.stripe.com/c/pay/cs_test',
  );
  assert.equal(paymentUrl('https://stripe.com/billing'), 'https://stripe.com/billing');
  for (const bad of [
    'javascript:alert(1)',
    'http://checkout.stripe.com/x',
    'https://stripe.com.evil.example/x',
    'https://evilstripe.com/x',
    'not a link',
  ]) {
    assert.throws(() => paymentUrl(bad));
  }
});

test('a picked Giphy GIF chooses the best rendition under the 10 MB cap', () => {
  const make = (file, size) => ({
    url: `https://media.giphy.com/media/abc123/${file}`,
    size: String(size),
  });
  const original = make('giphy.gif', MAX_GIF_BYTES + 1);
  const large = make('giphy-downsized-large.gif', MAX_GIF_BYTES + 2);
  const medium = make('giphy-downsized-medium.gif', 4_000_000);
  const downsized = make('giphy-downsized.gif', 1_500_000);
  assert.equal(pickGifUrl({ original, downsized_large: large, downsized_medium: medium }), medium.url);
  assert.equal(
    pickGifUrl({ original, downsized_large: make('giphy-downsized-large.gif', MAX_GIF_BYTES - 1) }),
    large.url,
  );
  assert.equal(pickGifUrl({ original, downsized: downsized }), downsized.url);
  assert.equal(pickGifUrl({ original: make('giphy.gif', MAX_GIF_BYTES) }), original.url);
  assert.equal(
    pickGifUrl({ original: { url: 'https://example.com/a.gif', size: '10' }, fixed_height: make('200.gif', 900) }),
    'https://media.giphy.com/media/abc123/200.gif',
  );
  assert.equal(pickGifUrl({ original: { url: 'https://example.com/a.gif', size: '10' } }), '');
});

test('an oversized Giphy link lists smaller Giphy renditions as fallbacks', () => {
  const picked = 'https://media.giphy.com/media/abc123/giphy.gif?cid=test';
  assert.equal(isGifUrl(picked), true);
  assert.deepEqual(gifCandidates(picked), [
    picked,
    'https://media.giphy.com/media/abc123/giphy-downsized-large.gif',
    'https://media.giphy.com/media/abc123/giphy-downsized-medium.gif',
    'https://media.giphy.com/media/abc123/giphy-downsized.gif',
  ]);
  assert.deepEqual(gifCandidates('https://example.com/media/abc123/giphy.gif'), []);
  assert.deepEqual(gifCandidates('http://media.giphy.com/media/abc123/giphy.gif'), []);
});

test('an oversized Giphy fetch falls back to a smaller Giphy file', async () => {
  const big = Buffer.alloc(1024 * 1024 + 1, 1);
  const small = Buffer.alloc(64, 2);
  const seen = [];
  const answer = (status, mime, bytes) =>
    new Response(bytes, {
      status,
      headers: { 'content-type': mime, 'content-length': String(bytes.length) },
    });
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.endsWith('/giphy.gif')) return answer(200, 'image/gif', big);
    if (url.endsWith('/giphy-downsized-large.gif') || url.endsWith('/giphy-downsized-medium.gif')) {
      return answer(404, 'image/gif', Buffer.from('not found'));
    }
    if (url.endsWith('/giphy-downsized.gif')) return answer(200, 'image/gif', small);
    return answer(404, 'text/plain', Buffer.from('no'));
  };
  const result = await fetchGif('https://media.giphy.com/media/abc123/giphy.gif', {
    maxBytes: 1024 * 1024,
    fetchImpl,
    timeoutMs: 5000,
    perTryMs: 1000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.mime, 'image/gif');
  assert.equal(result.bytes.length, 64);
  assert.deepEqual(
    seen.map((url) => url.split('/').pop()),
    [
      'giphy.gif',
      'giphy-downsized-large.gif',
      'giphy-downsized-medium.gif',
      'giphy-downsized.gif',
    ],
  );
});

test('a Giphy fetch with no Content-Length stops at the cap', async () => {
  const fetchImpl = async () =>
    new Response(Buffer.alloc(2048, 1), { status: 200, headers: { 'content-type': 'image/gif' } });
  const result = await fetchGif('https://media.giphy.com/media/abc123/giphy.gif', {
    maxBytes: 1024,
    fetchImpl,
    timeoutMs: 5000,
    perTryMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.error, 'That GIF is too large.');
});

test('a renewal reminder is due once, in the three days before the date', () => {
  const now = Date.UTC(2027, 0, 10, 12);
  const day = 24 * 60 * 60 * 1000;
  assert.equal(renewalReminderDue({ renewsAt: now + 2 * day, reminderFor: null }, now), true);
  assert.equal(renewalReminderDue({ renewsAt: now + 10 * day, reminderFor: null }, now), false);
  assert.equal(renewalReminderDue({ renewsAt: now - day, reminderFor: null }, now), false);
  assert.equal(
    renewalReminderDue({ renewsAt: now + 2 * day, reminderFor: now + 2 * day }, now),
    false,
  );
  assert.equal(
    renewalReminderDue({ renewsAt: now + 2 * day, reminderFor: now + 30 * day }, now),
    true,
  );
});

test('the renewal email names the date, the price and the no-refund rule', () => {
  const renewsAt = Date.UTC(2027, 0, 15, 12);
  const mail = renewalEmail({ planName: 'Cove Plus', priceCents: 500, renewsAt });
  assert.match(mail.subject, /Cove Plus/);
  assert.match(mail.text, /January 15, 2027/);
  assert.match(mail.text, /US\$5\.00/);
  assert.match(mail.text, /not refunded/);
  assert.match(mail.text, /cancel any time/i);
  assert.match(mail.html, /Manage your plan/);
});

test('a Neon pooler URL becomes the direct host without touching secrets', () => {
  const pooled =
    'postgresql://cove:p%40ss-pooler.example@ep-calm-pooler.c-3.eu-west-2.aws.neon.tech/cove?sslmode=require';
  const direct = directNeonUrl(pooled);
  assert.match(direct, /@ep-calm\.c-3\.eu-west-2\.aws\.neon\.tech\/cove/);
  assert.match(direct, /p%40ss-pooler\.example/);
  assert.equal(directNeonUrl(direct), direct);
  assert.equal(directNeonUrl(pooled, true), pooled);
  assert.equal(
    directNeonUrl('postgresql://u:p@db.example.com/cove'),
    'postgresql://u:p@db.example.com/cove',
  );
});

test('quota percent turns compute seconds into CU-hours', () => {
  assert.equal(quotaPercent(180_000), 50);
  assert.equal(quotaPercent(360_000), 100);
});

test('quota state warns at 75 and critical at 90', () => {
  assert.equal(quotaState(74.9), 'ok');
  assert.equal(quotaState(75), 'warn');
  assert.equal(quotaState(90), 'critical');
});

test('an open channel read cancels a slow hover read', () => {
  const gate = new ChannelLoadGate();
  const hover = gate.start('general', false);
  assert.equal(hover.reused, false);
  const open = gate.start('general', true);
  assert.equal(open.reused, false);
  assert.equal(hover.claim.controller.signal.aborted, true);
  assert.equal(gate.isCurrent('general', hover.claim), false);
  assert.equal(gate.isCurrent('general', open.claim), true);
});

test('a second open click starts a fresh read', () => {
  const gate = new ChannelLoadGate();
  const first = gate.start('general', true);
  const second = gate.start('general', true);
  assert.equal(second.reused, false);
  assert.equal(first.claim.controller.signal.aborted, true);
  assert.equal(gate.isCurrent('general', first.claim), false);
  assert.equal(gate.isCurrent('general', second.claim), true);
});

test('a background read shares an open read', () => {
  const gate = new ChannelLoadGate();
  const open = gate.start('general', true);
  const background = gate.start('general', false);
  assert.equal(background.reused, true);
  assert.equal(background.claim, open.claim);
});

test('a late old read cannot clear the newer one', () => {
  const gate = new ChannelLoadGate();
  const old = gate.start('general', true);
  const fresh = gate.start('general', true);
  assert.equal(gate.finish('general', old.claim), false);
  assert.equal(gate.has('general'), true);
  assert.equal(gate.finish('general', fresh.claim), true);
  assert.equal(gate.has('general'), false);
});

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

test('a saved status is not presence', () => {
  const live = {};
  assert.equal(shownPresence(live, { id: 'u1', status: 'online' }, 'me'), 'offline');
  assert.equal(shownPresence({ u1: 'idle' }, { id: 'u1', status: 'online' }, 'me'), 'idle');
  assert.equal(shownPresence(live, { id: 'me', status: 'dnd' }, 'me'), 'dnd');
  assert.equal(shownPresence(live, { id: 'bot', status: 'offline', isBot: true }, 'me'), 'online');
});

test('call quality has clear edges', () => {
  assert.equal(qualityLevel(null, null), 'checking');
  assert.equal(qualityLevel(40, 0), 'good');
  assert.equal(qualityLevel(300, 0), 'fair');
  assert.equal(qualityLevel(40, 3), 'fair');
  assert.equal(qualityLevel(600, 0), 'poor');
  assert.equal(qualityLevel(40, 6), 'poor');
});

test('a lost region is named in the alert check', () => {
  const allUp = {
    checkedServers: 6,
    totalServers: 6,
    servers: [
      { code: 'lhr', name: 'London', state: 'up' },
      { code: 'iad', name: 'Virginia', state: 'up' },
      { code: 'sin', name: 'Singapore', state: 'up' },
      { code: 'fra', name: 'Frankfurt', state: 'up' },
      { code: 'sjc', name: 'San Jose', state: 'up' },
      { code: 'nrt', name: 'Tokyo', state: 'up' },
    ],
  };
  assert.deepEqual(regionProblems(allUp), []);
  const lost = {
    ...allUp,
    checkedServers: 5,
    servers: allUp.servers.map((server) =>
      server.code === 'nrt' ? { ...server, state: 'unknown' } : server,
    ),
  };
  assert.deepEqual(regionProblems(lost), ['Tokyo (nrt) is not answering']);
  const down = {
    ...allUp,
    servers: allUp.servers.map((server) =>
      server.code === 'fra' ? { ...server, state: 'down' } : server,
    ),
  };
  assert.deepEqual(regionProblems(down), ['Frankfurt (fra) is down']);
  assert.equal(regionProblems({ servers: [] }).length, 1);
  assert.deepEqual(
    regionProblems({
      checkedServers: 5,
      totalServers: 6,
      servers: [{ code: 'lhr', name: 'London', state: 'up' }],
    }),
    ['Only 5 of 6 regions answered.'],
  );
});

test('the region check retries a transient loss and succeeds on a later try', async () => {
  const names = { lhr: 'London', iad: 'Virginia', sin: 'Singapore', fra: 'Frankfurt', sjc: 'San Jose', nrt: 'Tokyo' };
  const answer = (nrtState) => ({
    checkedServers: nrtState === 'up' ? 6 : 5,
    totalServers: 6,
    servers: Object.entries(names).map(([code, name]) => ({
      code,
      name,
      state: code === 'nrt' ? nrtState : 'up',
    })),
  });
  let calls = 0;
  const logs = [];
  const result = await checkRegions({
    base: 'https://example.test',
    attempts: 3,
    delayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      const body = calls < 3 ? answer('unknown') : answer('up');
      return { ok: true, status: 200, json: async () => body };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.match(logs[0], /lost Tokyo \(nrt\) is not answering/);
  assert.match(logs.at(-1), /ok  every region answered \(6\/6\)/);
});

test('the region check fails after every try still shows a lost region', async () => {
  let calls = 0;
  const logs = [];
  const lost = {
    checkedServers: 5,
    totalServers: 6,
    servers: [
      { code: 'lhr', name: 'London', state: 'up' },
      { code: 'nrt', name: 'Tokyo', state: 'unknown' },
    ],
  };
  const result = await checkRegions({
    base: 'https://example.test',
    attempts: 3,
    delayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => lost };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 3);
  assert.deepEqual(result.problems, ['Tokyo (nrt) is not answering']);
});

test('a stale configured peer is named in the peer alert check', () => {
  assert.deepEqual(peerProblems({ peerNetwork: { enabled: true, configured: 6, answered: 6, failed: 0 } }), []);
  assert.deepEqual(peerProblems({ peerNetwork: { enabled: true, configured: 6, answered: 5, failed: 1 } }), [
    '1 of 6 configured peers did not answer.',
  ]);
  assert.deepEqual(peerProblems({ peerNetwork: { enabled: true, configured: 1, answered: 0, failed: 1 } }), [
    '1 of 1 configured peer did not answer.',
  ]);
  assert.deepEqual(peerProblems({ peerNetwork: { enabled: false, configured: 0, answered: 0, failed: 0 } }), []);
  assert.equal(peerProblems({}).length, 1);
  assert.equal(peerProblems({ peerNetwork: { enabled: true, configured: 0, answered: 0, failed: 0 } }).length, 1);
  assert.equal(peerProblems({ peerNetwork: { enabled: true, configured: 2, answered: 3, failed: 0 } }).length, 1);
  assert.equal(peerProblems({ peerNetwork: { enabled: true, configured: 2, answered: 2, failed: 1 } }).length, 1);
});

test('the peer check retries a transient miss and succeeds on a later try', async () => {
  let calls = 0;
  const logs = [];
  const missing = { peerNetwork: { enabled: true, configured: 2, answered: 1, failed: 1 } };
  const healthy = { peerNetwork: { enabled: true, configured: 2, answered: 2, failed: 0 } };
  const result = await checkPeers({
    base: 'https://example.test',
    attempts: 3,
    delayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => (calls < 3 ? missing : healthy) };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.match(logs[0], /lost 1 of 2 configured peers did not answer/);
  assert.match(logs.at(-1), /ok  every configured peer answered \(2\/2\)/);
});

test('the peer check fails after every try still shows the stale peer', async () => {
  let calls = 0;
  const logs = [];
  const missing = { peerNetwork: { enabled: true, configured: 6, answered: 5, failed: 1 } };
  const result = await checkPeers({
    base: 'https://example.test',
    attempts: 3,
    delayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => missing };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 3);
  assert.deepEqual(result.problems, ['1 of 6 configured peers did not answer.']);
});

test('the peer check skips a status answer from before peer health existed', async () => {
  const logs = [];
  const result = await checkPeers({
    base: 'https://example.test',
    attempts: 2,
    delayMs: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, servers: [{ code: 'lhr', state: 'up' }] }),
    }),
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true);
  assert.match(logs[0], /does not report peer health yet/);
});

test('scheduled events validate times, place and limits', () => {
  const now = Date.UTC(2027, 0, 1, 12);
  const startsAt = now + 60 * 60_000;
  const endsAt = startsAt + 60 * 60_000;
  const good = parseEventInput(
    { title: '  Game night  ', description: 'Bring snacks.\n', location: '  Room 5 ', startsAt, endsAt },
    { now },
  );
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, {
    title: 'Game night',
    description: 'Bring snacks.',
    location: 'Room 5',
    channelId: null,
    startsAt,
    endsAt,
  });
  const channelId = '11111111-1111-4111-8111-111111111111';
  assert.equal(
    parseEventInput({ title: 'In channel', channelId, startsAt, endsAt }, { now }).ok,
    true,
  );
  assert.equal(parseEventInput({ title: 'No place', startsAt, endsAt }, { now }).ok, false);
  assert.equal(
    parseEventInput({ title: 'x', location: 'Room', startsAt, endsAt }, { now }).ok,
    false,
  );
  assert.equal(
    parseEventInput({ title: 'Backwards', location: 'Room', startsAt: endsAt, endsAt: startsAt }, { now }).ok,
    false,
  );
  assert.equal(
    parseEventInput(
      { title: 'Too long', location: 'Room', startsAt, endsAt: startsAt + 31 * 24 * 60 * 60_000 },
      { now },
    ).ok,
    false,
  );
  assert.equal(
    parseEventInput(
      { title: 'Past', location: 'Room', startsAt: now - 120_000, endsAt: now + 60_000 },
      { now },
    ).ok,
    false,
  );
  assert.equal(
    parseEventInput(
      { title: 'Far future', location: 'Room', startsAt: now + 400 * 24 * 60 * 60_000, endsAt: now + 401 * 24 * 60 * 60_000 },
      { now },
    ).ok,
    false,
  );
  const pastEvent = {
    id: 'e1',
    guild_id: 'g1',
    title: 'Old event',
    description: '',
    location: 'Room',
    channel_id: null,
    starts_at: now - 10 * 24 * 60 * 60_000,
    ends_at: now - 9 * 24 * 60 * 60_000,
    created_at: now - 11 * 24 * 60 * 60_000,
    updated_at: now - 11 * 24 * 60 * 60_000,
  };
  const rename = parseEventInput({ title: 'Renamed old event' }, { existing: pastEvent, now });
  assert.equal(rename.ok, true, 'a past event can be renamed without moving its start');
  assert.equal(rename.value.startsAt, pastEvent.starts_at);
});

test('an event view reports its phase and RSVP counts', () => {
  const now = Date.UTC(2027, 0, 1, 12);
  const row = {
    id: 'e1',
    guild_id: 'g1',
    title: 'Game night',
    description: 'Bring snacks',
    location: 'Room',
    channel_id: null,
    created_by: 'u1',
    starts_at: now + 60_000,
    ends_at: now + 3_600_000,
    created_at: now - 60_000,
    updated_at: now - 60_000,
  };
  const upcoming = eventView(row, { interestedCount: 2, goingCount: 1, myRsvp: 'going', now });
  assert.equal(upcoming.status, 'upcoming');
  assert.equal(upcoming.interestedCount, 2);
  assert.equal(upcoming.goingCount, 1);
  assert.equal(upcoming.myRsvp, 'going');
  assert.equal(eventView({ ...row, starts_at: now - 1000, ends_at: now + 1000 }, { now }).status, 'active');
  assert.equal(eventView({ ...row, starts_at: now - 2000, ends_at: now - 1000 }, { now }).status, 'ended');
});

test('pre-deploy peer guard flags stale, missing, duplicate, wrong-app and invalid peers', () => {
  const machines = [{ id: 'aaaaaaaaaaaa' }, { id: 'bbbbbbbbbbbb' }];
  const good =
    'http://aaaaaaaaaaaa.vm.covevoice.internal:8787,http://bbbbbbbbbbbb.vm.covevoice.internal:8787';
  assert.deepEqual(peerConfigProblems(machines, good, { app: 'covevoice' }).problems, []);
  assert.deepEqual(peerConfigProblems([{ id: 'aaaaaaaaaaaa' }], '', { app: 'covevoice' }).problems, []);

  const stale = peerConfigProblems(
    machines,
    'http://aaaaaaaaaaaa.vm.covevoice.internal:8787,http://cccccccccccc.vm.covevoice.internal:8787',
    { app: 'covevoice' },
  ).problems;
  assert.ok(stale.some((line) => line.includes('is stale')), 'the stale peer is named');
  assert.ok(stale.some((line) => line.includes('bbbbbbbbbbbb is missing')), 'the missing machine is named');

  const duplicate = peerConfigProblems(
    machines,
    'http://aaaaaaaaaaaa.vm.covevoice.internal:8787,http://aaaaaaaaaaaa.vm.covevoice.internal:8787,http://bbbbbbbbbbbb.vm.covevoice.internal:8787',
    { app: 'covevoice' },
  ).problems;
  assert.ok(duplicate.some((line) => line.includes('more than once')), 'a duplicate peer is named');

  const wrongApp = peerConfigProblems(
    machines,
    'http://aaaaaaaaaaaa.vm.covevoice.internal:8787,http://bbbbbbbbbbbb.vm.other-app.internal:8787',
    { app: 'covevoice' },
  ).problems;
  assert.ok(wrongApp.some((line) => line.includes('points at other-app')), 'a wrong-app peer is named');

  assert.ok(
    peerConfigProblems(machines, 'not a url', { app: 'covevoice' }).problems.some((line) =>
      line.includes('not a valid URL'),
    ),
  );
  assert.ok(
    peerConfigProblems(machines, 'http://aaaaaaaaaaaa.vm.covevoice.internal:9999', { app: 'covevoice' }).problems.some(
      (line) => line.includes('uses port 9999'),
    ),
  );
  assert.ok(
    peerConfigProblems(machines, '', { app: 'covevoice' }).problems.some((line) =>
      line.includes('COVE_PEERS is not set'),
    ),
  );
  assert.deepEqual(parseGuardArgs(['--app', 'covevoice', '--port', '8787'], {}), {
    app: 'covevoice',
    port: 8787,
  });
  assert.match(parseGuardArgs([], {}).error, /Set --app/);
});

test('the pre-deploy peer guard reads the started machine and checks its peer list', () => {
  const machines = [{ id: 'aaaaaaaaaaaa', state: 'started' }, { id: 'bbbbbbbbbbbb', state: 'stopped' }];
  const calls = [];
  const lines = [];
  const run = (_fly, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'machines') return { status: 0, stdout: JSON.stringify(machines) };
    return {
      status: 0,
      stdout: JSON.stringify({
        exit_code: 0,
        stdout:
          'http://aaaaaaaaaaaa.vm.covevoice.internal:8787,http://bbbbbbbbbbbb.vm.covevoice.internal:8787\n',
        stderr: '',
      }),
    };
  };
  const result = runPeerGuard({ app: 'covevoice', run, log: (line) => lines.push(line) });
  assert.equal(result.ok, true);
  assert.match(lines[0], /ok  COVE_PEERS matches 2 machines for covevoice \(2\/2\)/);
  assert.ok(calls.some((call) => call.includes('machine exec aaaaaaaaaaaa printenv COVE_PEERS -a covevoice --json')));
});

test('a custom status trims, caps and clears cleanly', () => {
  assert.deepEqual(cleanCustomStatus('  playing\n  games  ', '🎮'), {
    text: 'playing games',
    emoji: '🎮',
  });
  assert.equal(cleanCustomStatus('x'.repeat(300), '').text.length, 128);
  assert.deepEqual(cleanCustomStatus('', ''), { text: '', emoji: '' });
  assert.equal(customStatusOf('', ''), null);
  assert.deepEqual(customStatusOf('hello', ''), { text: 'hello', emoji: null });
  assert.equal(customStatusLabel({ text: 'hello', emoji: '👋' }), '👋 hello');
  assert.equal(customStatusLabel({ text: '', emoji: '🎧' }), '🎧');
  assert.equal(customStatusLabel(null), '');
});

test('route helpers own standalone paths, reset and modal entry points', () => {
  assert.equal(publicPageForPath('/reset'), 'reset');
  assert.equal(publicPageForPath('/RESET/'), 'reset');
  assert.equal(isStandalonePath('/reset'), true);
  assert.equal(isStandalonePath('/reset/'), true);
  assert.equal(isStandalonePath('/settings'), true);
  assert.equal(isStandalonePath('/settings/server'), true);
  assert.equal(isStandalonePath('/invite/abc123'), true);
  assert.equal(isStandalonePath('/dm-invite/code-123'), true);
  assert.equal(isStandalonePath('/pricing'), true);
  assert.equal(isStandalonePath('/bots'), true);
  assert.equal(isStandalonePath('/admin'), true);
  assert.equal(isStandalonePath('/oauth2/authorize'), true);
  assert.equal(isStandalonePath('/oauth2/authorize/'), true);
  assert.equal(publicPageForPath('/oauth2/authorize'), null);
  assert.equal(isStandalonePath('/'), false);
  assert.equal(isStandalonePath('/friends'), false);
  assert.equal(isStandalonePath('/dms'), false);
  assert.equal(
    isStandalonePath('/g/130213af-a579-42c7-a627-0d135899f6c4/f98ca599-8300-4d87-8ee5-f503088605c5'),
    false,
  );
  assert.equal(isStandalonePath('/dm/0474eb56-c03a-4c9c-bb6a-2d9c263edd22'), false);
  assert.deepEqual(modalForPath('/invite/AbC123'), { kind: 'join-invite', code: 'AbC123' });
  assert.deepEqual(modalForPath('/settings/server/'), { kind: 'guild-settings' });
  assert.deepEqual(modalForPath('/settings'), { kind: 'user-settings' });
  assert.equal(dmInviteCodeForPath('/dm-invite/Code_12'), 'Code_12');
  assert.equal(normalizePath('/DMS/'), '/dms');
  assert.deepEqual(viewForPath('/dm/0474eb56-c03a-4c9c-bb6a-2d9c263edd22'), {
    view: 'dms',
    dmId: '0474eb56-c03a-4c9c-bb6a-2d9c263edd22',
  });
  assert.deepEqual(viewForPath('/friends'), { view: 'friends', dmId: null });
  assert.deepEqual(viewForPath('/'), { view: 'guild', dmId: null });
});

test('message search filters parse names, media, dates and channels', () => {
  assert.deepEqual(parseSearchQuery('hello from:@Alice has:image before:2026-01-31 after:2025-01-01 in:#general'), {
    text: 'hello',
    from: 'Alice',
    has: 'image',
    before: Date.UTC(2026, 0, 31),
    after: Date.UTC(2025, 0, 1),
    in: 'general',
  });
  assert.equal(parseSearchQuery('from:alice').text, '');
  assert.equal(parseSearchQuery('has:file').has, 'file');
  assert.match(parseSearchQuery('has:unknown').error ?? '', /has:image/);
  assert.match(parseSearchQuery('before:2026-02-31').error ?? '', /dates like/);
  assert.match(parseSearchQuery('before:2025-01-01 after:2026-01-01').error ?? '', /after date/);
  assert.match(parseSearchQuery('from:').error ?? '', /after from/);
  assert.match(parseSearchQuery('in:').error ?? '', /after in/);
});

test('AutoMod rules normalize words and match each rule kind', () => {
  assert.deepEqual(normalizeWords(' Bad, bad\nGOOD  DAY ,, '), ['bad', 'good day']);
  assert.deepEqual(normalizeWords(['One', 'one', 'two']), ['one', 'two']);

  const keyword = parseRuleInput({
    name: 'Words',
    kind: 'keyword',
    words: ['Bad', 'bad', 'good day'],
    action: 'block',
  });
  assert.equal(keyword.ok, true);
  assert.equal(keyword.value.words, 'bad\ngood day');
  assert.equal(keyword.value.timeout_minutes, null);
  assert.equal(keyword.value.enabled, true);

  assert.equal(parseRuleInput({ name: '', kind: 'keyword', words: ['x'], action: 'block' }).ok, false);
  assert.equal(parseRuleInput({ name: 'N', kind: 'nope', action: 'block' }).ok, false);
  assert.equal(parseRuleInput({ name: 'N', kind: 'keyword', words: [], action: 'block' }).ok, false);
  assert.equal(parseRuleInput({ name: 'N', kind: 'mentions', threshold: 1, action: 'block' }).ok, false);
  assert.equal(
    parseRuleInput({ name: 'N', kind: 'keyword', words: ['x'], action: 'timeout', timeoutMinutes: 5 }).ok,
    false,
  );
  const timeout = parseRuleInput({
    name: 'Time out',
    kind: 'keyword',
    words: ['x'],
    action: 'timeout',
    timeoutMinutes: 60,
  });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.value.timeout_minutes, 60);
  const keptDisabled = parseRuleInput(
    { name: 'Still off', kind: 'invite', action: 'block' },
    { enabled: false },
  );
  assert.equal(keptDisabled.ok, true);
  assert.equal(keptDisabled.value.enabled, false);

  assert.equal(ruleMatches({ kind: 'keyword', words: 'bad\ngood day' }, 'A BAD word'), true);
  assert.equal(ruleMatches({ kind: 'keyword', words: 'bad' }, 'nothing here'), false);
  assert.equal(ruleMatches({ kind: 'invite' }, 'join discord.gg/abcdef'), true);
  assert.equal(ruleMatches({ kind: 'invite' }, 'https://example.com/about'), false);
  assert.equal(ruleMatches({ kind: 'link' }, 'see www.example.com/page'), true);
  assert.equal(ruleMatches({ kind: 'link' }, 'no address here'), false);
  assert.equal(ruleMatches({ kind: 'mentions', threshold: 3 }, 'hi @alice @bob @carol'), true);
  assert.equal(ruleMatches({ kind: 'mentions', threshold: 3 }, 'hi @alice @bob'), false);
  assert.equal(ruleMatches({ kind: 'mentions', threshold: 3 }, 'mail@alice @bob @carol'), false);
  assert.equal(ruleMatches({ kind: 'mentions', threshold: 3 }, 'mail@alice @bob @carol @dave'), true);

  const rules = [
    { id: 'alert', kind: 'keyword', words: 'same', action: 'alert' },
    { id: 'block', kind: 'keyword', words: 'same', action: 'block' },
    { id: 'timeout', kind: 'keyword', words: 'same', action: 'timeout' },
  ];
  assert.equal(pickMatchingRule(rules, 'same words')?.id, 'timeout', 'timeout outranks block and alert');
  assert.equal(pickMatchingRule(rules.slice(0, 2), 'same words')?.id, 'block', 'block outranks alert');
  assert.equal(pickMatchingRule(rules.slice(0, 1), 'same words')?.id, 'alert');
  assert.equal(pickMatchingRule(rules, 'other words'), null);
});

test('forum tags keep their shape and limits', () => {
  assert.equal(cleanForumTag(' help ').value, 'help');
  assert.deepEqual(cleanChannelTags(['Help', 'help', ' News ']).value, ['Help', 'News']);
  assert.equal(cleanChannelTags(Array.from({ length: 11 }, (_, i) => `t${i}`)).ok, false);
  assert.equal(cleanChannelTags('help').ok, false);
  assert.equal(cleanForumTag('<bad>').ok, false);
  assert.equal(cleanForumTag('x'.repeat(25)).ok, false);

  const fixed = cleanPostTags(['HELP', 'news'], ['Help', 'Showcase', 'News']);
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.value, ['Help', 'News'], 'known tags keep the forum spelling');
  assert.equal(cleanPostTags(['nope'], ['Help']).ok, false);
  assert.equal(
    cleanPostTags(['a', 'b', 'c', 'd', 'e', 'f'], ['a', 'b', 'c', 'd', 'e', 'f']).ok,
    false,
    'a post picks at most five tags',
  );
  assert.equal(cleanPostTags(['a', 'b', 'c', 'd'], []).ok, false, 'free tags stop at three');
  assert.deepEqual(cleanPostTags(['a', 'b', 'c'], []).value, ['a', 'b', 'c']);
  assert.deepEqual(storedTags(['a', 3, null, 'b']), ['a', 'b']);
  assert.deepEqual(storedTags(null), []);
});

test('link previews validate addresses and block private networks', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '::7f00:1',
    '2002:7f00:1::',
    'fec0::1',
    '64:ff9b::a00:1',
    '2001::1',
    '2001:db8::1',
    'ff02::1',
  ]) {
    assert.equal(isPrivateAddress(address), true, `${address} is private`);
  }
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('::ffff:8.8.8.8'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);

  assert.deepEqual(validatePreviewUrl('https://example.com/page#part'), {
    ok: true,
    url: 'https://example.com/page',
  });
  assert.equal(validatePreviewUrl('https://example.com/a?b=1').url, 'https://example.com/a?b=1');
  for (const bad of [
    'ftp://example.com/x',
    'javascript:alert(1)',
    'http://localhost/x',
    'http://127.0.0.1/x',
    'http://[::1]/x',
    'http://10.0.0.1/x',
    'http://192.168.1.1/x',
    'http://169.254.169.254/latest',
    'https://user:pass@example.com/x',
    'https://example.com:8443/x',
    'https://intranet/x',
    'https://example.com/a b',
    'not a url',
  ]) {
    assert.equal(validatePreviewUrl(bad).ok, false, `${bad} is refused`);
  }
});

test('link preview metadata decodes text and rejects private pictures', () => {
  const html = `<html><head><title>Fallback &amp; Title</title>
    <meta property="og:title" content="Cove &amp; Friends">
    <meta name="description" content="A &lt;b&gt;small&lt;/b&gt; place.">
    <meta property="og:site_name" content="Cove">
    <meta property="og:image" content="/share.png">
  </head></html>`;
  assert.deepEqual(parseMetadata(html, 'https://www.example.com/posts/1'), {
    title: 'Cove & Friends',
    description: 'A small place.',
    siteName: 'Cove',
    imageUrl: 'https://www.example.com/share.png',
  });
  const privateImage = `<title>Hi</title>
    <meta property="og:image" content="http://127.0.0.1/secret.png">`;
  assert.equal(parseMetadata(privateImage, 'https://example.com/')?.imageUrl, null);
  assert.deepEqual(parseMetadata('<title>Hi</title>', 'https://www.example.com/a'), {
    title: 'Hi',
    description: null,
    siteName: 'example.com',
    imageUrl: null,
  });
  assert.equal(parseMetadata('<meta property="og:image" content="/x.png">', 'https://example.com/'), null);
});

test('a stopped call ring does not sound when audio resumes later', async () => {
  const originalWindow = globalThis.window;
  const started = [];
  const pendingResumes = [];
  let disconnects = 0;
  let intervalCallback = null;
  const context = {
    state: 'suspended',
    currentTime: 0,
    destination: {},
    resume() {
      return new Promise((resolve) => {
        pendingResumes.push(resolve);
      });
    },
    createOscillator() {
      return {
        type: 'sine',
        frequency: { setValueAtTime() {} },
        connect(node) {
          return node;
        },
        start() {
          started.push('osc');
        },
        stop() {},
      };
    },
    createGain() {
      let connected = false;
      return {
        gain: {
          value: 1,
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect(node) {
          connected = true;
          return node;
        },
        disconnect() {
          if (connected) {
            connected = false;
            disconnects += 1;
          }
        },
      };
    },
  };
  globalThis.window = {
    AudioContext: function FakeAudioContext() {
      return context;
    },
    setInterval(callback) {
      intervalCallback = callback;
      return 1;
    },
    clearInterval() {
      intervalCallback = null;
    },
  };
  try {
    startRinging('incoming');
    stopRinging();
    for (const resolve of pendingResumes) resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(started.length, 0, 'queued ring notes do not start after stop');
    assert.equal(intervalCallback, null, 'the ring timer is cleared');
    assert.ok(disconnects >= 1, 'the ring output is disconnected');

    context.state = 'running';
    startRinging('incoming');
    assert.equal(started.length, 2, 'an active ring plays its pulse');
    stopRinging();
    assert.equal(intervalCallback, null, 'stop clears the active ring timer');
    const before = started.length;
    if (intervalCallback) intervalCallback();
    assert.equal(started.length, before, 'no note starts after the ring stops');
  } finally {
    stopRinging();
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test('the sound switch tells the call ringer when it changes', () => {
  const seen = [];
  const unsubscribe = subscribeSounds(() => seen.push(soundsEnabled()));
  try {
    setSoundsEnabled(false);
    setSoundsEnabled(true);
    assert.deepEqual(seen, [false, true]);
    assert.equal(soundsEnabled(), true);
  } finally {
    unsubscribe();
    setSoundsEnabled(true);
  }
});

test('the last seen label stays short and honest', () => {
  const now = 100 * 24 * 60 * 60_000;
  assert.equal(lastSeenLabel(undefined, now), null);
  assert.equal(lastSeenLabel(now - 5_000, now), 'Last seen just now');
  assert.equal(lastSeenLabel(now - 5 * 60_000, now), 'Last seen 5 min ago');
  assert.equal(lastSeenLabel(now - 3 * 60 * 60_000, now), 'Last seen 3 h ago');
  assert.equal(lastSeenLabel(now - 2 * 24 * 60 * 60_000, now), 'Last seen 2 days ago');
});

test('the helper bot starts in the US East production region or when asked locally', () => {
  assert.equal(helperBotWanted({ FLY_REGION: 'iad' }), true);
  assert.equal(helperBotWanted({ FLY_REGION: 'lhr' }), false);
  assert.equal(helperBotWanted({ FLY_REGION: 'lhr', COVE_HELPER: '1' }), true);
  assert.equal(helperBotWanted({}), false);
});

test('the Rust legal pages stay identical to the shared legal text', () => {
  const rust = JSON.parse(
    readFileSync(
      new URL('../../rust/crates/cove-server/src/public_legal.json', import.meta.url),
      'utf8',
    ),
  );
  assert.deepEqual(rust, LEGAL_DOCS);
});
