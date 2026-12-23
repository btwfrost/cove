// Real browser check for a closed-tab push notice.
//
//   npm run check:push-notice
//
// Serves the production public/sw.js inside a tiny wrapper that records the
// showNotification result, registers it in real Chromium, closes the app tab,
// then delivers a push event through the browser's DevTools protocol. No push
// service is needed: Chromium itself runs the production push handler while
// the Cove tab is closed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REAL_SW = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

const WRAPPER_SW = `
importScripts('/real-sw.js');
const original = self.registration.showNotification.bind(self.registration);
self.registration.showNotification = async (title, options = {}) => {
  let shown = true;
  let error = '';
  try {
    await original(title, options);
  } catch (err) {
    shown = false;
    error = String(err && err.message ? err.message : err);
  }
  try {
    await fetch('/__notice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title,
        body: options.body || '',
        tag: options.tag || '',
        data: options.data || {},
        shown,
        error,
      }),
    });
  } catch {}
  if (!shown) throw new Error(error || 'showNotification failed');
};
`;

test('a closed tab gets a real service worker push notice', async (t) => {
  const notices = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/__notice' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        try {
          notices.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          /* ignore malformed */
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (url.pathname === '/real-sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(REAL_SW);
      return;
    }
    if (url.pathname === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(WRAPPER_SW);
      return;
    }
    if (url.pathname === '/' || url.pathname === '/app') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Cove push check</title><p>closed-tab test</p>');
      return;
    }
    res.writeHead(404);
    res.end('no');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  // New headless Chromium (not the old headless shell) supports notifications.
  const browser = await chromium.launch({ headless: true, channel: 'chromium' });
  t.after(async () => {
    await browser.close().catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
  });

  const context = await browser.newContext();
  await context.grantPermissions(['notifications'], { origin: base });
  const browserCdp = await browser.newBrowserCDPSession();
  await browserCdp.send('Browser.grantPermissions', {
    origin: base,
    permissions: ['notifications'],
  });
  const page = await context.newPage();
  await page.goto(`${base}/app`);
  const permission = await page.evaluate(() => Notification.permission);
  assert.equal(permission, 'granted', 'the check browser allows notices for Cove');
  const scope = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    await registration.update().catch(() => undefined);
    return registration.scope;
  });
  assert.equal(scope, `${base}/`, 'the production service worker is registered');

  // Close the Cove tab. The browser stays open with no page for Cove.
  await page.close();
  const blank = await context.newPage();
  await blank.goto('about:blank');

  const cdp = await context.newCDPSession(blank);
  const registrations = new Map();
  cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
    for (const entry of event.registrations) {
      if (entry.scopeURL === `${base}/`) registrations.set(entry.registrationId, entry);
    }
  });
  await cdp.send('ServiceWorker.enable');
  const end = Date.now() + 5000;
  while (!registrations.size && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(registrations.size > 0, 'Chromium reports the Cove service worker registration');
  const registrationId = registrations.keys().next().value;

  const payload = {
    title: 'Incoming call',
    body: 'Ada is calling you',
    url: '/dm/real-notice-check',
    tag: 'call-real-notice-check',
  };
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin: base,
    registrationId,
    data: JSON.stringify(payload),
  });

  const waitEnd = Date.now() + 5000;
  while (notices.length === 0 && Date.now() < waitEnd) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(notices.length, 1, 'the production push handler shows one notice');
  const notice = notices[0];
  assert.equal(notice.shown, true, `showNotification resolved: ${notice.error}`);
  assert.equal(notice.title, 'Incoming call');
  assert.equal(notice.body, 'Ada is calling you');
  assert.equal(notice.tag, 'call-real-notice-check');
  assert.equal(notice.data.url, '/dm/real-notice-check');
  console.log(
    `real push notice ok: shown=${notice.shown} title=${JSON.stringify(notice.title)} tag=${notice.tag}`,
  );
});
