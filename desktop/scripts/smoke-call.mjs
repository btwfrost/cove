// Runs the real Electron call popup check with its own temporary profile,
// waits for Electron to exit, then removes that profile and returns the smoke
// exit code. This keeps the temp folder clean on every run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electron = require('electron');
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = path.join(os.tmpdir(), 'cove-smoke-call');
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

const child = spawn(
  electron,
  [`--user-data-dir=${profile}`, desktopDir, '--smoke-call'],
  {
    cwd: desktopDir,
    stdio: 'inherit',
    env: { ...process.env, COVE_SMOKE_CALL_PROFILE: profile },
  },
);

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
    console.error(`call popup smoke failed to start: ${error.message}`);
    resolve(1);
  });
  child.once('exit', (exitCode, signal) => {
    resolve(exitCode ?? (signal ? 1 : 0));
  });
});

const cleaned = await removeProfile();
if (!cleaned) console.error(`smoke profile was not removed: ${profile}`);
else console.log('call popup smoke profile cleaned');
process.exit(code === 0 && cleaned ? 0 : 1);
