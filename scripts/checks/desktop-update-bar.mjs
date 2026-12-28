// Checks the desktop update bar states in Chromium with a mocked shell bridge.
// Run after `npm run build`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
    return;
  }
  let file = path.join(DIST, decodeURIComponent(url.pathname));
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(DIST, 'index.html');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const browser = await chromium.launch({ headless: true });
try {
  async function open(mode) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript((kind) => {
      if (kind === 'old') {
        window.coveDesktop = { version: '1.0.40', platform: 'windows', ringsCalls: true };
        return;
      }
      if (kind === 'ready') {
        try {
          localStorage.setItem(
            'cove-appearance-v1',
            JSON.stringify({ theme: 'aurora', icon: 'ocean', customUrl: '', dim: 42 }),
          );
        } catch {
          /* a fresh context may not have storage yet */
        }
      }
      window.__trayIcons = [];
      window.coveDesktop = {
        version: '1.0.40',
        platform: 'windows',
        ringsCalls: true,
        updateState: async () =>
          kind === 'ready' ? { ready: true, version: '1.0.41' } : { ready: false, version: null },
        restartToUpdate: async () => {
          window.__restarted = true;
          return true;
        },
        setTrayIcon: async (theme) => {
          window.__trayIcons.push(theme);
          return true;
        },
        onUpdateReady: (callback) => {
          window.__updateReady = callback;
          return () => {
            window.__updateReady = null;
          };
        },
        onShowUpdate: (callback) => {
          window.__showUpdate = callback;
          return () => {
            window.__showUpdate = null;
          };
        },
      };
    }, mode);
    await page.route('**/api/config', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          turnstileSiteKey: '',
          siteOrigin: null,
          supportEmail: 'support@covevoice.com',
          operatorName: 'Cove',
          emailSignup: false,
          desktopVersion: '1.0.41',
          desktopMinimum: '1.0.11',
          downloadUrl: '/download/windows',
          rustDesktopVersion: '1.0.41',
          rustDownloadUrl: '/download/rust',
          desktopOutdated: false,
        }),
      }),
    );
    await page.route('**/api/bootstrap**', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Sign in first.' }),
      }),
    );
    await page.goto(`http://127.0.0.1:${port}/app`, { waitUntil: 'domcontentloaded' });
    return { context, page };
  }

  // A new shell with a finished background download shows Restart, not Download.
  {
    const { context, page } = await open('ready');
    const bar = page.locator('[data-desktop-update-bar]');
    await bar.waitFor({ timeout: 8000 });
    const text = (await bar.innerText()).replace(/\s+/g, ' ').trim();
    assert.match(text, /This build is 1\.0\.40\. 1\.0\.41 is ready\./, 'bar names the right builds');
    assert.match(text, /Restart to use it\. No download needed\./, 'bar says no download is needed');
    assert.equal(await bar.locator('a').count(), 0, 'bar has no download link');
    const trayIcons = await page.evaluate(() => window.__trayIcons);
    assert.ok(trayIcons.includes('ocean'), 'the chosen app icon theme reaches the tray bridge');
    // Dismissing Later hides the bar. A manual shell check brings it back with
    // onShowUpdate instead of opening a second native dialog.
    await page.getByRole('button', { name: 'Close update notice' }).click();
    await bar.waitFor({ state: 'hidden' });
    // A newly staged update pushes the bar back with the new version.
    await page.evaluate(() => window.__updateReady?.('1.0.42'));
    await bar.waitFor({ state: 'visible' });
    assert.match(await bar.innerText(), /1\.0\.42/, 'a ready push updates the bar version');
    await page.getByRole('button', { name: 'Close update notice' }).click();
    await bar.waitFor({ state: 'hidden' });
    // A manual shell check brings the dismissed bar back without a second dialog.
    await page.evaluate(() => window.__showUpdate?.());
    await bar.waitFor({ state: 'visible' });
    const restart = bar.getByRole('button', { name: 'Restart', exact: true });
    await restart.waitFor({ state: 'visible' });
    await restart.click();
    await page.waitForFunction(() => window.__restarted === true);
    await context.close();
  }

  // Before the native download finishes, no update bar appears.
  {
    const { context, page } = await open('not-ready');
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('[data-desktop-update-bar]').count(), 0, 'not-ready bar is hidden');
    await context.close();
  }

  // An older shell without the update bridge gets no download bar.
  {
    const { context, page } = await open('old');
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('[data-desktop-update-bar]').count(), 0, 'old shell bar is hidden');
    await context.close();
  }
  console.log('desktop update bar checks passed');
} finally {
  await browser.close();
  server.close();
}
