import test from 'node:test';
import assert from 'node:assert/strict';
import { FAILURE_WINDOW_MS, mailState, senderIsActive } from '../../server/mail-health.mjs';

const FROM = 'no-reply@covevoice.com';
const now = 1_800_000_000_000;

test('an active sender with the exact address passes', () => {
  assert.equal(senderIsActive([{ email: FROM, active: true }], FROM), true);
});

test('a deactivated sender with the exact address fails', () => {
  assert.equal(senderIsActive([{ email: FROM, active: false }], FROM), false);
});

test('an authenticated and verified domain covers every address on it', () => {
  assert.equal(
    senderIsActive(
      [],
      FROM,
      [{ domain_name: 'covevoice.com', authenticated: true, verified: true }],
    ),
    true,
  );
});

test('an unverified or unauthenticated domain does not pass', () => {
  assert.equal(
    senderIsActive(
      [],
      FROM,
      [{ domain_name: 'covevoice.com', authenticated: true, verified: false }],
    ),
    false,
  );
  assert.equal(
    senderIsActive(
      [],
      FROM,
      [{ domain_name: 'covevoice.com', authenticated: false, verified: true }],
    ),
    false,
  );
  assert.equal(
    senderIsActive(
      [],
      FROM,
      [{ domain_name: 'example.com', authenticated: true, verified: true }],
    ),
    false,
  );
});

test('an empty sender address is never ready', () => {
  assert.equal(senderIsActive([{ email: '', active: true }], ''), false);
});

test('a recent failed send is reported across machines', () => {
  assert.equal(mailState({ senderActive: true, lastSend: { ok: false, at: now - 1000 }, now }), 'failed');
});

test('an old failed send stops colouring the page', () => {
  assert.equal(
    mailState({ senderActive: true, lastSend: { ok: false, at: now - FAILURE_WINDOW_MS - 1 }, now }),
    'ok',
  );
});

test('inactive sender wins over a recent failure', () => {
  assert.equal(
    mailState({ senderActive: false, lastSend: { ok: false, at: now - 1000 }, now }),
    'inactive',
  );
});

test('unknown sender is a check error, not a delivery claim', () => {
  assert.equal(mailState({ senderActive: null, lastSend: null, now }), 'error');
});

test('a successful send with an active sender is healthy', () => {
  assert.equal(
    mailState({ senderActive: true, lastSend: { ok: true, at: now - 1000 }, now }),
    'ok',
  );
});
