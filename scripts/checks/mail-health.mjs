import test from 'node:test';
import assert from 'node:assert/strict';
import { FAILURE_WINDOW_MS, mailState, senderIsActive } from '../../server/mail-health.mjs';

const FROM = 'no-reply@covevoice.com';
const now = 1_800_000_000_000;

test('active exact sender passes', () => {
  assert.equal(senderIsActive([{ Email: FROM, Status: 'Active' }], FROM), true);
});

test('an active domain sender covers every address on that domain', () => {
  assert.equal(
    senderIsActive([{ Email: '*@covevoice.com', Status: 'Active' }], FROM),
    true,
  );
});

test('inactive sender is a failure, even with a wildcard inactive', () => {
  assert.equal(senderIsActive([{ Email: FROM, Status: 'Inactive' }], FROM), false);
  assert.equal(
    senderIsActive([{ Email: FROM, Status: 'Inactive' }, { Email: '*@covevoice.com', Status: 'Inactive' }], FROM),
    false,
  );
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
