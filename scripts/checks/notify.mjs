// Checks for browser and desktop notice routing.
// Run with: node --experimental-strip-types --test scripts/checks/notify.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const desktopShown = [];
const clickListeners = [];
const webShown = [];
const listeners = new Map();
let permission = 'default';
let permissionAsks = 0;
let desktopResult = true;

function addListener(type, fn) {
  listeners.set(type, [...(listeners.get(type) ?? []), fn]);
}

function removeListener(type, fn) {
  listeners.set(type, (listeners.get(type) ?? []).filter((one) => one !== fn));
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

  constructor(title, options) {
    this.title = title;
    this.options = options;
    this.onclick = null;
    webShown.push(this);
  }

  close() {}
}

globalThis.Notification = FakeNotification;
globalThis.document = { hidden: true, hasFocus: () => false };
globalThis.window = {
  Notification: FakeNotification,
  focus() {},
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  addEventListener: addListener,
  removeEventListener: removeListener,
};
globalThis.localStorage = { getItem: () => null, setItem: () => {} };

const notify = await import('../../src/lib/notify.ts');

test('the first gesture asks the browser for notice permission', () => {
  notify.armNotifyPrompt();
  assert.equal(permissionAsks, 0);
  for (const fn of [...(listeners.get('pointerdown') ?? [])]) fn({});
  assert.equal(permissionAsks, 1);
});

test('an allowed browser shows a notice and a click runs the action', () => {
  let opened = false;
  notify.showNotice('Incoming call', 'Ada is calling you', () => {
    opened = true;
  });
  assert.equal(webShown.length, 1);
  assert.equal(webShown[0].title, 'Incoming call');
  assert.equal(webShown[0].options.body, 'Ada is calling you');
  webShown[0].onclick();
  assert.equal(opened, true);
});

test('the Windows shell sends notices through the main process and returns clicks', () => {
  let opened = false;
  permission = 'denied';
  window.coveDesktop = {
    version: '1.0.19',
    notify(notice) {
      desktopShown.push(notice);
      return Promise.resolve(desktopResult);
    },
    onNoticeClick(callback) {
      clickListeners.push(callback);
      return () => {};
    },
  };
  const before = webShown.length;
  notify.showNotice('Incoming call', 'Ada is calling you', () => {
    opened = true;
  });
  assert.equal(desktopShown.length, 1);
  assert.equal(webShown.length, before);
  const sent = desktopShown[0];
  assert.match(sent.id, /^n/);
  assert.equal(sent.title, 'Incoming call');
  assert.equal(sent.body, 'Ada is calling you');
  assert.equal(clickListeners.length, 1);
  clickListeners[0](sent.id);
  assert.equal(opened, true);
});

test('the Windows shell does not ask for a browser permission', () => {
  permission = 'default';
  const before = permissionAsks;
  notify.askNotifyPermission();
  notify.armNotifyPrompt();
  assert.equal(permissionAsks, before);
});

test('a shell that cannot show a notice falls back to the page notice', async () => {
  permission = 'granted';
  desktopResult = false;
  const before = webShown.length;
  notify.showNotice('New message', 'Ada: hello');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(webShown.length, before + 1);
  assert.equal(webShown[webShown.length - 1].title, 'New message');
});

test('a call reaches the desktop shell while the window is focused', () => {
  desktopResult = true;
  globalThis.document = { hidden: false, hasFocus: () => true };
  const before = desktopShown.length;
  let opened = false;
  notify.showNotice(
    'Incoming call',
    'Ada is calling you',
    () => {
      opened = true;
    },
    { force: true, kind: 'call', tag: 'call:dm-1' },
  );
  assert.equal(desktopShown.length, before + 1);
  const sent = desktopShown[desktopShown.length - 1];
  assert.equal(sent.kind, 'call');
  assert.equal(sent.tag, 'call:dm-1');
  clickListeners[0](sent.id);
  assert.equal(opened, true);
  globalThis.document = { hidden: true, hasFocus: () => false };
});

test('a quiet message stays in the app while the window is focused', () => {
  desktopResult = true;
  globalThis.document = { hidden: false, hasFocus: () => true };
  const before = desktopShown.length;
  notify.showNotice('New message', 'Ada: hello');
  assert.equal(desktopShown.length, before);
  globalThis.document = { hidden: true, hasFocus: () => false };
});
