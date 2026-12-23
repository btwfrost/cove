// Checks for notices that arrive while Cove is closed (public/sw.js).
// Run with: node --test scripts/checks/push.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public/sw.js'),
  'utf8',
);

function loadWorker() {
  const listeners = new Map();
  const shown = [];
  const navigated = [];
  const opened = [];
  let focusCount = 0;
  const self = {
    location: { origin: 'https://covevoice.com' },
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    skipWaiting() {},
    registration: {
      showNotification(title, options) {
        shown.push({ title, options });
        return Promise.resolve();
      },
    },
    clients: {
      async matchAll() {
        return [
          {
            url: 'https://covevoice.com/app',
            focus: async () => {
              focusCount += 1;
            },
            navigate: async (url) => {
              navigated.push(url);
            },
          },
        ];
      },
      async openWindow(url) {
        opened.push(url);
      },
    },
    caches: {
      keys: async () => [],
      delete: async () => false,
      open: async () => ({ match: async () => null, put: async () => {} }),
    },
  };
  vm.runInNewContext(source, {
    self,
    URL,
    Response: { error: () => ({}) },
    fetch: async () => ({ ok: false }),
    console,
  });
  return { listeners, shown, navigated, opened, focusCount: () => focusCount };
}

test('a closed-tab push shows a call notice and opens the call on click', async () => {
  const worker = loadWorker();
  let waited = null;
  worker.listeners.get('push')[0]({
    data: {
      json: () => ({
        title: 'Incoming call',
        body: 'Ada is calling you',
        url: '/dm/abc',
        tag: 'call-abc',
      }),
    },
    waitUntil(promise) {
      waited = promise;
    },
  });
  await waited;
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].title, 'Incoming call');
  assert.equal(worker.shown[0].options.body, 'Ada is calling you');
  assert.equal(worker.shown[0].options.tag, 'call-abc');
  assert.equal(worker.shown[0].options.data.url, '/dm/abc');

  let clickWait = null;
  let closed = false;
  worker.listeners.get('notificationclick')[0]({
    notification: {
      close() {
        closed = true;
      },
      data: { url: '/dm/abc' },
    },
    waitUntil(promise) {
      clickWait = promise;
    },
  });
  await clickWait;
  assert.equal(closed, true, 'the notice closes on click');
  assert.equal(worker.focusCount(), 1, 'an open Cove window comes to the front');
  assert.equal(worker.navigated[0], '/dm/abc', 'the open window goes to the call');
});

test('a push link to another site opens Cove instead', async () => {
  const worker = loadWorker();
  let clickWait = null;
  worker.listeners.get('notificationclick')[0]({
    notification: { close() {}, data: { url: 'https://evil.example/phish' } },
    waitUntil(promise) {
      clickWait = promise;
    },
  });
  await clickWait;
  assert.equal(worker.navigated[0], '/', 'an outside link is replaced with Cove');
});
