// Dry-run checks for the staging voice script: they exercise argument
// validation and the tunnel target plan without staging credentials or Fly.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'staging-voice.mjs');
const baseEnv = {
  STAGING_CONFIRM: 'cove-staging-voice',
  STAGING_COOKIE_A: 'cookie-a',
  STAGING_COOKIE_B: 'cookie-b',
  STAGING_VOICE_CHANNEL: '11111111-1111-1111-1111-111111111111',
  STAGING_BUS_SECRET: 'staging-bus-secret-value',
  STAGING_DRY_RUN: '1',
};

function run(extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(baseEnv)) delete env[name];
  delete env.STAGING_APP_PORT;
  return spawnSync(process.execPath, [script], {
    env: { ...env, ...baseEnv, ...extra },
    encoding: 'utf8',
  });
}

test('dry run plans a local free port to the remote 8787 port', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /remote port 8787/);
  assert.match(result.stdout, /proxy local-free-port:8787 0123456789a\.vm\.cove-staging-voice\.internal -a cove-staging-voice/);
});

test('STAGING_APP_PORT changes the remote tunnel port', () => {
  const result = run({ STAGING_APP_PORT: '9000' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /remote port 9000/);
  assert.match(result.stdout, /local-free-port:9000/);
  assert.doesNotMatch(result.stdout, /:8787/);
});

test('invalid STAGING_APP_PORT refuses to run', () => {
  const result = run({ STAGING_APP_PORT: '70000' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /STAGING_APP_PORT must be a valid TCP port/);
});
