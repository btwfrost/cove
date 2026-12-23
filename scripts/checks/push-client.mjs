// Checks for the browser side of closed-tab push subscriptions.
// Run with: node --experimental-strip-types --test scripts/checks/push-client.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
const calls = [];
let permission = 'granted';
let permissionAsks = 0;
let existing = null;

function subscription(endpoint = 'https://fcm.googleapis.com/fcm/send/test') {
  return {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: 'test-key', auth: 'test-auth' } }),
    unsubscribe: async () => {
      existing = null;
      return true;
    },
  };
}

class FakeNotification {
  static get permission() {
    return permission;
  }

  static requestPermission() {
    permissionAsks += 1;
    permission = 'granted';
    return Promise.resolve('granted');
  }
}

globalThis.Notification = FakeNotification;
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};
globalThis.window = {
  Notification: FakeNotification,
  PushManager: function PushManager() {},
  atob: (value) => Buffer.from(value, 'base64').toString('binary'),
};
Object.defineProperty(globalThis, 'navigator', {
  value: {
    serviceWorker: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => existing,
          subscribe: async () => {
            existing = subscription();
            return existing;
          },
        },
      }),
    },
  },
  configurable: true,
});
globalThis.fetch = async (url) => {
  calls.push(String(url));
  if (String(url).includes('/push/key')) {
    return { ok: true, json: async () => ({ publicKey: 'AQAB' }) };
  }
  return { ok: true, json: async () => ({ ok: true }) };
};

const push = await import('../../src/lib/push.ts');

test('automatic setup stays off after the user turns alerts off', async () => {
  store.set('cove.push.off', '1');
  permission = 'granted';
  const message = await push.enablePush({ auto: true });
  assert.equal(message, '', 'an opt-out is not an error');
  assert.equal(calls.length, 0, 'no push request is sent after an opt-out');
});

test('automatic setup never asks for browser permission by itself', async () => {
  store.clear();
  permission = 'default';
  const before = permissionAsks;
  const message = await push.enablePush({ auto: true });
  assert.equal(message, '');
  assert.equal(permissionAsks, before, 'the browser permission prompt needs a click');
  assert.equal(calls.length, 0);
});

test('turning notices on clears the opt-out and saves a subscription', async () => {
  store.set('cove.push.off', '1');
  permission = 'granted';
  existing = null;
  const message = await push.enablePush();
  assert.equal(message, '');
  assert.equal(store.has('cove.push.off'), false, 'the explicit switch clears the opt-out');
  assert.ok(calls.includes('/api/push/key'));
  assert.ok(calls.includes('/api/push/subscribe'));
});

test('automatic setup subscribes when permission is granted and no opt-out exists', async () => {
  store.clear();
  permission = 'granted';
  existing = subscription('https://fcm.googleapis.com/fcm/send/existing');
  const before = calls.length;
  const message = await push.enablePush({ auto: true });
  assert.equal(message, '');
  assert.ok(calls.slice(before).includes('/api/push/subscribe'));
});

test('turning notices off unsubscribes and records the opt-out', async () => {
  store.clear();
  existing = subscription();
  const message = await push.disablePush();
  assert.equal(message, '');
  assert.equal(store.get('cove.push.off'), '1');
  assert.equal(existing, null, 'the browser subscription is removed');
  assert.ok(calls.includes('/api/push/unsubscribe'));
});
