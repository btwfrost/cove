// Feature check for the web update manifest that lets an open app restart into
// a new web build without a Windows installer update.
import assert from 'node:assert/strict';

export async function runWebUpdateChecks(ctx) {
  const { base } = ctx;
  const shell = await fetch(`${base}/app`);
  assert.equal(shell.status, 200, 'the app shell answers');
  const html = await shell.text();
  const build = /<meta\s+name="cove-build"\s+content="([^"]+)"/i.exec(html)?.[1] ?? '';
  assert.ok(build && build !== 'dev', 'the app shell carries the built web id');

  const update = await fetch(`${base}/api/update`);
  assert.equal(update.status, 200, 'the update endpoint answers without sign-in');
  assert.match(
    update.headers.get('cache-control') ?? '',
    /no-store/,
    'the update answer is never cached',
  );
  const data = await update.json();
  assert.equal(
    data.webBuild,
    build,
    'the update endpoint names the same web build that the shell serves',
  );
  assert.ok(
    typeof data.desktopVersion === 'string' && data.desktopVersion.length > 0,
    'the update answer keeps the standard desktop version for native shells',
  );
  assert.ok(
    typeof data.rustDesktopVersion === 'string' && data.rustDesktopVersion.length > 0,
    'the update answer keeps the Rust desktop version for native shells',
  );

  const worker = await fetch(`${base}/service-worker`);
  assert.equal(worker.status, 200, 'the service worker answers');
  assert.ok(
    !(await worker.text()).includes('__COVE_BUILD__'),
    'the service worker build placeholder is replaced',
  );
}
