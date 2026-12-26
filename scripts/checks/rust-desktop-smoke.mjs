// Runs the built Rust desktop exe through its Windows smoke switches with a
// temporary app profile and a local HTTP stub. Covers the shell window, call
// popup, tray alert and the updater feed download/SHA-512/signature staging path.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  let exe = 'rust/target/release/cove-desktop.exe';
  let only = '';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--exe') {
      exe = argv[++index] || '';
    } else if (arg.startsWith('--exe=')) {
      exe = arg.slice('--exe='.length);
    } else if (arg === '--only') {
      only = argv[++index] || '';
    } else if (arg.startsWith('--only=')) {
      only = arg.slice('--only='.length);
    } else if (!arg.startsWith('-')) {
      exe = arg;
    }
  }
  return { exe, only };
}

const options = parseArgs(process.argv.slice(2));
const exe = path.resolve(repoRoot, options.exe || 'rust/target/release/cove-desktop.exe');
const allModes = ['smoke', 'call', 'tray', 'update'];
const selected = options.only
  ? options.only
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  : allModes;
const unknown = selected.filter((mode) => !allModes.includes(mode));
if (!selected.length || unknown.length) {
  console.error(`unknown smoke mode: ${unknown.join(', ') || '(empty)'}`);
  process.exit(2);
}
if (!fs.existsSync(exe)) {
  console.error(`Rust desktop exe not found: ${exe}`);
  process.exit(1);
}

const updateVersion = '9.9.9';
const updateName = `Cove-${updateVersion}-setup.exe`;
// Test-only Tauri minisign key and signatures for the deterministic smoke
// payload. The app overrides its embedded production key with
// COVE_UPDATE_PUBLIC_KEY for these local checks.
const testUpdatePublicKey =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEEzMkMxMENFNjU5RkUyRDQKUldUVTRwOWx6aEFzby9uMTVxTWFncGllaVBBV0dUSjNCVDNSN2ZMejJjMGlMMlJEQWZsZ3BrNm0K';
const goodUpdateSignature =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUVTRwOWx6aEFzb3pONmdGVTNNWlk1SWQvN0hPRjZqYzY4QTBxMXpIelhQeGlQMTRsWDhmWGVRWlBGSURxOTB4amVNSEdiY1RGQ0FZZkwvdVd2RmFxbG1BOVNhWllFaGdRPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MTgwODI5CWZpbGU6Q292ZS05LjkuOS1zZXR1cC5leGUJdmVyc2lvbjo5LjkuOQpBMEdPMEZ4Zm9ZbFo1L0FWVTN5RTBsVGFYNEdSU0c1QTVIMGltYndKYUR0SVRpVS9qMHhLb1dvZG5MTHF6diswVkl4N0E0a2d4OTN3MExXOVlKZWVDZz09Cg==';
const badUpdateSignature =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTbzBDTXdGc1ZsTmUvbHZhMTR2azJjd3FPamk5UldlNjB4OEl3UXV1NUZlMWg4OUhYeWpsZ1hBRGxkQklYSFJ0bTY5eTh2RUNzMVN2QXN3SHpoRFhFTHg0dGJDdFZWVXcwPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MTgwODMwCWZpbGU6Q292ZS05LjkuOS1zZXR1cC5leGUJdmVyc2lvbjo5LjkuOQpOQTlTS0F3SnNRZGpkWXRncS8ySXY2cmJkdEVSbEoyb1ExOHMyVUk1WjFMTFB5emIxRjd5WktkdC9mZVhDbUZEVXFnOWZpdGV5cDNIVUZlV1phd0VCZz09Cg==';
const updatePayload = Buffer.alloc(4096);
for (let index = 0; index < updatePayload.length; index += 1) {
  updatePayload[index] = (index * 31 + 7) & 0xff;
}
const updateHash = createHash('sha512').update(updatePayload).digest('base64');
const badHash = createHash('sha512').update('not the installer').digest('base64');

function feedText(hash, includeChecksum = true) {
  const lines = [
    `version: ${updateVersion}`,
    'files:',
    `  - url: ${updateName}`,
  ];
  if (includeChecksum) lines.push(`    sha512: ${hash}`);
  lines.push(`    size: ${updatePayload.length}`, `path: ${updateName}`);
  if (includeChecksum) lines.push(`sha512: ${hash}`);
  lines.push("releaseDate: '2026-12-25T00:00:00.000Z'", '');
  return lines.join('\n');
}

const html =
  '<!doctype html><html><head><title>Cove smoke</title></head><body><p>Rust desktop smoke page</p></body></html>';

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (
    url.pathname === '/good/latest.yml' ||
    url.pathname === '/bad/latest.yml' ||
    url.pathname === '/missing/latest.yml' ||
    url.pathname === '/badsig/latest.yml'
  ) {
    const body = url.pathname.startsWith('/missing/')
      ? feedText('', false)
      : feedText(url.pathname.startsWith('/bad/') ? badHash : updateHash);
    res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
    return;
  }
  if (
    url.pathname === `/good/${updateName}` ||
    url.pathname === `/bad/${updateName}` ||
    url.pathname === `/badsig/${updateName}`
  ) {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(updatePayload.length),
      'cache-control': 'no-store',
    });
    res.end(updatePayload);
    return;
  }
  if (
    url.pathname === `/good/${updateName}.sig` ||
    url.pathname === `/bad/${updateName}.sig` ||
    url.pathname === `/badsig/${updateName}.sig`
  ) {
    const signature = url.pathname.startsWith('/badsig/')
      ? badUpdateSignature
      : goodUpdateSignature;
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(signature);
    return;
  }
  if (url.pathname === '/' || url.pathname === '/app' || url.pathname === '/login') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

async function startServer() {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function stopServer() {
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function formatOutput(result) {
  const parts = [];
  if (result.timedOut) parts.push('process timed out');
  if (result.signal) parts.push(`signal=${result.signal}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${result.stdout.trim()}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trim()}`);
  return parts.join('\n') || 'no output';
}

function runExe(flag, profile, siteUrl, extraEnv = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(exe, [flag], {
      cwd: repoRoot,
      env: {
        ...process.env,
        COVE_URL: siteUrl,
        COVE_USER_DATA_DIR: profile,
        WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview2'),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* process may already be gone */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => {
      finish({ code: 1, signal: null, stdout, stderr: `${stderr}${error.message}\n`, timedOut });
    });
    child.once('exit', (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function expectSuccess(result, flag) {
  if (result.timedOut) {
    throw new Error(`${flag} timed out\n${formatOutput(result)}`);
  }
  if (result.code !== 0) {
    throw new Error(`${flag} exited with code ${result.code}\n${formatOutput(result)}`);
  }
}

function expectContains(result, text, flag) {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (!combined.includes(text)) {
    throw new Error(`${flag} output is missing ${JSON.stringify(text)}\n${formatOutput(result)}`);
  }
}

async function removeProfile(profile) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* WebView2 helper processes can hold files briefly */
    }
    if (!fs.existsSync(profile)) return true;
    await sleep(250);
  }
  return !fs.existsSync(profile);
}

async function withProfile(name, callback) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `cove-rust-${name}-`));
  let failed = null;
  try {
    await callback(profile);
  } catch (error) {
    failed = error;
  }
  const cleaned = await removeProfile(profile);
  if (!cleaned) {
    throw new Error(`smoke profile was not removed: ${profile}`);
  }
  if (failed) throw failed;
}

let siteUrl = '';
try {
  siteUrl = await startServer();
  if (selected.includes('smoke')) {
    await withProfile('smoke', async (profile) => {
      const result = await runExe('--smoke', profile, siteUrl);
      expectSuccess(result, '--smoke');
      expectContains(result, `ready url=${siteUrl}/app`, '--smoke');
      console.log('ok   --smoke loaded the local app page and exited');
    });
  }
  if (selected.includes('call')) {
    await withProfile('call', async (profile) => {
      const result = await runExe('--smoke-call', profile, siteUrl);
      expectSuccess(result, '--smoke-call');
      expectContains(result, 'call popup visible=true onTop=true onScreen=true', '--smoke-call');
      expectContains(result, 'ringing=on', '--smoke-call');
      expectContains(result, 'call popup ring confirmed=true', '--smoke-call');
      expectContains(result, 'call popup closed=true', '--smoke-call');
      expectContains(result, 'call popup silent fallback=ok', '--smoke-call');
      expectContains(result, 'call popup unexpected close fallback=ok', '--smoke-call');
      expectContains(result, 'call popup smoke ok', '--smoke-call');
      console.log('ok   --smoke-call showed and closed the call popup');
    });
  }
  if (selected.includes('tray')) {
    await withProfile('tray', async (profile) => {
      const result = await runExe('--smoke-tray', profile, siteUrl);
      expectSuccess(result, '--smoke-tray');
      expectContains(
        result,
        'tray call alert hidden=true tray=true visible=true onTop=true onScreen=true',
        '--smoke-tray',
      );
      expectContains(result, 'ringing=on', '--smoke-tray');
      expectContains(result, 'tray call alert closed=true', '--smoke-tray');
      expectContains(result, 'tray call alert smoke ok', '--smoke-tray');
      console.log('ok   --smoke-tray hid to the tray and showed and closed the alert');
    });
  }
  if (selected.includes('update')) {
    await withProfile('update', async (profile) => {
      const result = await runExe('--smoke-update', profile, siteUrl, {
        COVE_UPDATE_FEED: `${siteUrl}/good`,
        COVE_UPDATE_PUBLIC_KEY: testUpdatePublicKey,
      });
      expectSuccess(result, '--smoke-update');
      expectContains(
        result,
        `update smoke version=${updateVersion} file=${updateName} bytes=${updatePayload.length} sha512=ok signature=ok`,
        '--smoke-update',
      );
      expectContains(result, 'update smoke ok', '--smoke-update');
      const staged = path.join(profile, 'updates', updateName);
      if (!fs.existsSync(staged)) {
        throw new Error(`staged updater file is missing: ${staged}`);
      }
      const stagedBytes = fs.readFileSync(staged);
      if (!stagedBytes.equals(updatePayload)) {
        throw new Error('staged updater bytes did not match the local feed');
      }
      const logPath = path.join(profile, 'updater.log');
      if (!fs.existsSync(logPath)) throw new Error(`updater log is missing: ${logPath}`);
      const messages = fs
        .readFileSync(logPath, 'utf8')
        .split('\n')
        .map((line) => line.replace(/^\S+ /, ''));
      for (const expected of [
        'checking',
        `found ${updateVersion}`,
        'downloading 0%',
        'downloading 100%',
        'signature ok',
        `downloaded ${updateVersion}`,
      ]) {
        if (!messages.includes(expected)) {
          throw new Error(`updater log is missing "${expected}": ${messages.join(' | ')}`);
        }
      }
      console.log(
        'ok   --smoke-update verified latest.yml, SHA-512 and the Tauri signature and staged the installer',
      );
    });
    await withProfile('update-bad', async (profile) => {
      const result = await runExe('--smoke-update', profile, siteUrl, {
        COVE_UPDATE_FEED: `${siteUrl}/bad`,
        COVE_UPDATE_PUBLIC_KEY: testUpdatePublicKey,
      });
      if (result.timedOut) {
        throw new Error(`--smoke-update bad checksum timed out\n${formatOutput(result)}`);
      }
      if (result.code === 0) {
        throw new Error(`--smoke-update accepted a wrong SHA-512\n${formatOutput(result)}`);
      }
      expectContains(result, 'update checksum did not match', '--smoke-update');
      const staged = path.join(profile, 'updates', updateName);
      if (fs.existsSync(staged)) {
        throw new Error('a wrong SHA-512 still staged an installer file');
      }
      console.log('ok   --smoke-update rejected a wrong SHA-512 without staging a file');
    });
    await withProfile('update-badsig', async (profile) => {
      const result = await runExe('--smoke-update', profile, siteUrl, {
        COVE_UPDATE_FEED: `${siteUrl}/badsig`,
        COVE_UPDATE_PUBLIC_KEY: testUpdatePublicKey,
      });
      if (result.timedOut) {
        throw new Error(`--smoke-update bad signature timed out\n${formatOutput(result)}`);
      }
      if (result.code === 0) {
        throw new Error(`--smoke-update accepted a wrong signature\n${formatOutput(result)}`);
      }
      expectContains(result, 'update signature verification failed', '--smoke-update');
      const staged = path.join(profile, 'updates', updateName);
      if (fs.existsSync(staged)) {
        throw new Error('a wrong signature still staged an installer file');
      }
      console.log('ok   --smoke-update rejected a wrong Tauri signature without staging a file');
    });
    await withProfile('update-missing', async (profile) => {
      const result = await runExe('--smoke-update', profile, siteUrl, {
        COVE_UPDATE_FEED: `${siteUrl}/missing`,
        COVE_UPDATE_PUBLIC_KEY: testUpdatePublicKey,
      });
      if (result.timedOut) {
        throw new Error(`--smoke-update missing checksum timed out\n${formatOutput(result)}`);
      }
      if (result.code === 0) {
        throw new Error(`--smoke-update accepted a feed without a SHA-512\n${formatOutput(result)}`);
      }
      expectContains(result, 'update feed has no checksum', '--smoke-update');
      const staged = path.join(profile, 'updates', updateName);
      if (fs.existsSync(staged)) {
        throw new Error('a feed without a SHA-512 still staged an installer file');
      }
      console.log('ok   --smoke-update rejected a feed without a SHA-512 checksum');
    });
  }
  console.log('Rust desktop smoke passed');
} catch (error) {
  console.error(`Rust desktop smoke failed: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  await stopServer().catch(() => undefined);
}
