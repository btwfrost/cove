// Guard tests for the staging voice CLI and its helpers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseRemotePort,
  proxyArguments,
  readStagingCredentials,
  selectMachineIds,
  STAGING_APP,
} from './staging-voice-core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'staging-voice.mjs');
const validEnv = {
  STAGING_CONFIRM: STAGING_APP,
  STAGING_COOKIE_A: 'cookie-a',
  STAGING_COOKIE_B: 'cookie-b',
  STAGING_VOICE_CHANNEL: '11111111-1111-1111-1111-111111111111',
  STAGING_BUS_SECRET: 'staging-bus-secret-value',
};

test('port and proxy arguments default to the remote 8787 port', () => {
  assert.equal(parseRemotePort(undefined), 8787);
  assert.equal(parseRemotePort('9000'), 9000);
  assert.throws(() => parseRemotePort('70000'), /valid TCP port/);
  assert.deepEqual(proxyArguments({ localPort: 'local-free-port', id: '0123456789a' }), [
    'proxy',
    'local-free-port:8787',
    '0123456789a.vm.cove-staging-voice.internal',
    '-a',
    'cove-staging-voice',
  ]);
  assert.equal(
    proxyArguments({ localPort: 19000, remotePort: 9000, id: '0123456789a' })[1],
    '19000:9000',
  );
});

test('machine selection keeps only unique started machines of the staging app', () => {
  assert.deepEqual(
    selectMachineIds([
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'bbbbbbbbbb', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'cccccccccc', state: 'started', image_ref: { repository: 'other-app' } },
      { id: 'dddddddddd', state: 'stopped', image_ref: { repository: STAGING_APP } },
      { id: 'not-valid', state: 'started', image_ref: { repository: STAGING_APP } },
    ]),
    ['aaaaaaaaaa', 'bbbbbbbbbb'],
  );
});

test('staging credentials require confirmation, distinct cookies and a channel UUID', () => {
  const credentials = readStagingCredentials(validEnv);
  assert.deepEqual(credentials.cookies, ['cove_session=cookie-a', 'cove_session=cookie-b']);
  assert.throws(() => readStagingCredentials({ ...validEnv, STAGING_CONFIRM: '' }), /STAGING_CONFIRM/);
  assert.throws(
    () => readStagingCredentials({ ...validEnv, STAGING_COOKIE_B: 'cookie-a' }),
    /two distinct session cookies/,
  );
  assert.throws(
    () => readStagingCredentials({ ...validEnv, STAGING_BUS_SECRET: 'short' }),
    /valid bus secret/,
  );
});

function runCli(extraEnv = {}) {
  const env = { ...process.env };
  for (const name of ['STAGING_CONFIRM', 'STAGING_COOKIE_A', 'STAGING_COOKIE_B', 'STAGING_VOICE_CHANNEL', 'STAGING_BUS_SECRET', 'STAGING_APP_PORT']) {
    delete env[name];
  }
  return spawnSync(process.execPath, [cli], {
    env: { ...env, ...validEnv, ...extraEnv },
    encoding: 'utf8',
  });
}

test('the CLI refuses to run without staging credentials or with a bad port', () => {
  const missing = runCli({ STAGING_CONFIRM: '' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Set STAGING_CONFIRM=cove-staging-voice/);
  const badPort = runCli({ STAGING_APP_PORT: '70000' });
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /STAGING_APP_PORT must be a valid TCP port/);
});
