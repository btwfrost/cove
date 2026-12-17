// Tests for the staging voice CLI, its helpers and the local two-machine flow.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseRemotePort,
  proxyArguments,
  readStagingCredentials,
  runStagingVoice,
  selectMachineIds,
  STAGING_APP,
} from './staging-voice-core.mjs';
import {
  FIXTURE_CHANNEL,
  FIXTURE_SECRET,
  startStagingFixture,
} from './staging-voice-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'staging-voice.mjs');
const fixtureScript = path.join(here, 'staging-voice-fixture.mjs');
const validEnv = {
  STAGING_CONFIRM: STAGING_APP,
  STAGING_COOKIE_A: 'cookie-a',
  STAGING_COOKIE_B: 'cookie-b',
  STAGING_VOICE_CHANNEL: '11111111-1111-1111-1111-111111111111',
  STAGING_BUS_SECRET: 'staging-bus-secret-value',
};

test('port, proxy, machine and credential helpers validate their inputs', () => {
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
  assert.deepEqual(
    selectMachineIds([
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'bbbbbbbbbb', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'cccccccccc', state: 'started', image_ref: { repository: 'other-app' } },
      { id: 'dddddddddd', state: 'stopped', image_ref: { repository: STAGING_APP } },
    ]),
    ['aaaaaaaaaa', 'bbbbbbbbbb'],
  );
  assert.deepEqual(readStagingCredentials(validEnv).cookies, ['cove_session=cookie-a', 'cove_session=cookie-b']);
  assert.throws(() => readStagingCredentials({ ...validEnv, STAGING_CONFIRM: '' }), /STAGING_CONFIRM/);
  assert.throws(() => readStagingCredentials({ ...validEnv, STAGING_COOKIE_B: 'cookie-a' }), /two distinct/);
  assert.throws(() => readStagingCredentials({ ...validEnv, STAGING_BUS_SECRET: 'short' }), /valid bus secret/);
});

test('the CLI refuses to run without staging credentials or with a bad port', () => {
  const env = { ...process.env };
  for (const name of ['STAGING_CONFIRM', 'STAGING_COOKIE_A', 'STAGING_COOKIE_B', 'STAGING_VOICE_CHANNEL', 'STAGING_BUS_SECRET', 'STAGING_APP_PORT']) {
    delete env[name];
  }
  const missing = spawnSync(process.execPath, [cli], { env: { ...env, ...validEnv, STAGING_CONFIRM: '' }, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Set STAGING_CONFIRM=cove-staging-voice/);
  const badPort = spawnSync(process.execPath, [cli], { env: { ...env, ...validEnv, STAGING_APP_PORT: '70000' }, encoding: 'utf8' });
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /STAGING_APP_PORT must be a valid TCP port/);
});

async function runFixture(remotePort = 8787) {
  const fixture = await startStagingFixture();
  const logs = [];
  try {
    await runStagingVoice({
      app: STAGING_APP,
      publicBase: fixture.publicBase,
      remotePort,
      fly: process.execPath,
      flyPrefix: [fixtureScript],
      env: { ...process.env, ...fixture.flyEnv(remotePort) },
      credentials: {
        secret: FIXTURE_SECRET,
        channel: FIXTURE_CHANNEL,
        cookies: ['cove_session=cookie-a', 'cove_session=cookie-b'],
      },
      log: (line) => logs.push(line),
    });
    assert.equal(logs.length, 4);
    assert.ok(logs.some((line) => line.includes('voice join, call data and leave cross the two machines')));
  } finally {
    await fixture.close();
  }
}

test('staging voice flow runs end to end through local tunnels and sockets', async () => {
  await runFixture();
});

test('staging voice flow uses a configured remote tunnel port', async () => {
  await runFixture(9000);
});
