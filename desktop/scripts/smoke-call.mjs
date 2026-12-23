// Runs a real Electron alert smoke test with its own temporary profile, waits
// for Electron to exit, then removes that profile and returns the exit code.
//   --tray  checks a call alert while Cove is hidden in the notification area
//           and serves a small local page for the hidden app window.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electron = require('electron');
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const trayMode = process.argv.includes('--tray');
const profile = path.join(os.tmpdir(), trayMode ? 'cove-smoke-tray' : 'cove-smoke-call');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function removeProfile() {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* helper processes may still hold a file for a moment */
    }
    if (!fs.existsSync(profile)) return true;
    await sleep(200);
  }
  return !fs.existsSync(profile);
}

try {
  fs.rmSync(profile, { recursive: true, force: true });
} catch {
  /* a previous run may still be closing; Electron uses its own lock */
}

let site = null;
let siteUrl = '';
if (trayMode) {
  site = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/app') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Cove tray smoke</title><p>tray alert test</p>');
      return;
    }
    res.writeHead(404);
    res.end('no');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
}

const child = spawn(electron, [`--user-data-dir=${profile}`, desktopDir, trayMode ? '--smoke-tray' : '--smoke-call'], {
  cwd: desktopDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    COVE_SMOKE_PROFILE: profile,
    ...(trayMode ? { COVE_URL: siteUrl } : {}),
  },
});

// Forward Ctrl+C or a stop signal so Electron does not keep the profile lock.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  if (child.exitCode === null) child.kill();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

const code = await new Promise((resolve) => {
  child.once('error', (error) => {
    console.error(`alert smoke failed to start: ${error.message}`);
    resolve(1);
  });
  child.once('exit', (exitCode, signal) => {
    resolve(exitCode ?? (signal ? 1 : 0));
  });
});

if (site) await new Promise((resolve) => site.close(resolve));
const cleaned = await removeProfile();
const label = trayMode ? 'tray call alert' : 'call popup';
if (!cleaned) console.error(`${label} smoke profile was not removed: ${profile}`);
else console.log(`${label} smoke profile cleaned`);
process.exit(code === 0 && cleaned ? 0 : 1);
