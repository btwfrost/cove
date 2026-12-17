// Tests for the staging voice CLI, helpers, local two-machine flow and failure paths.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseRemotePort,
  readStagingCredentials,
  runStagingVoice,
  STAGING_APP,
} from './staging-voice-core.mjs';
import { proxyArguments, selectMachineIds } from './staging-voice-fly.mjs';
import {
  FIXTURE_CHANNEL,
  FIXTURE_SECRET,
  startStagingFixture,
} from './staging-voice-fixture.mjs';
import { fixtureFlyEnv } from './staging-voice-fake-fly.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'staging-voice.mjs');
const setupCli = path.join(here, 'staging-voice-setup.mjs');
const fixtureScript = path.join(here, 'staging-voice-fake-fly.mjs');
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

test('the CLI and setup command refuse to run without confirmation or with a bad port', () => {
  const env = { ...process.env };
  for (const name of ['STAGING_CONFIRM', 'STAGING_SETUP_CONFIRM', 'STAGING_COOKIE_A', 'STAGING_COOKIE_B', 'STAGING_VOICE_CHANNEL', 'STAGING_BUS_SECRET', 'STAGING_APP_PORT']) {
    delete env[name];
  }
  const missing = spawnSync(process.execPath, [cli], { env: { ...env, ...validEnv, STAGING_CONFIRM: '' }, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Set STAGING_CONFIRM=cove-staging-voice/);
  const badPort = spawnSync(process.execPath, [cli], { env: { ...env, ...validEnv, STAGING_APP_PORT: '70000' }, encoding: 'utf8' });
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /STAGING_APP_PORT must be a valid TCP port/);
  const noSetupConfirm = spawnSync(process.execPath, [setupCli], { env, encoding: 'utf8' });
  assert.equal(noSetupConfirm.status, 1);
  assert.match(noSetupConfirm.stderr, /STAGING_SETUP_CONFIRM=cove-staging-voice/);
  const setupBadPort = spawnSync(process.execPath, [setupCli], {
    env: { ...env, STAGING_SETUP_CONFIRM: STAGING_APP, STAGING_APP_PORT: '70000' },
    encoding: 'utf8',
  });
  assert.equal(setupBadPort.status, 1);
  assert.match(setupBadPort.stderr, /STAGING_APP_PORT must be a valid TCP port/);
});

function voiceOptions(fixture, { remotePort = 8787, flyExtra = {}, ...overrides } = {}) {
  return {
    app: STAGING_APP,
    publicBase: fixture.publicBase,
    remotePort,
    fly: process.execPath,
    flyPrefix: [fixtureScript],
    env: { ...process.env, ...fixtureFlyEnv(fixture.ports, remotePort, flyExtra) },
    credentials: {
      secret: FIXTURE_SECRET,
      channel: FIXTURE_CHANNEL,
      cookies: ['cove_session=cookie-a', 'cove_session=cookie-b'],
    },
    log: () => {},
    ...overrides,
  };
}

async function withFixture(options, fn) {
  const fixture = await startStagingFixture(options);
  try {
    return await fn(fixture);
  } finally {
    await fixture.close();
  }
}

async function runFixture(remotePort = 8787) {
  await withFixture({}, async (fixture) => {
    const logs = [];
    await runStagingVoice(voiceOptions(fixture, { remotePort, log: (line) => logs.push(line) }));
    assert.equal(logs.length, 4);
    assert.ok(logs.some((line) => line.includes('voice join, call data and leave cross the two machines')));
  });
}

test('staging voice flow runs end to end through local tunnels and sockets', async () => {
  await runFixture();
});

test('staging voice flow uses a configured remote tunnel port', async () => {
  await runFixture(9000);
});

test('staging voice fails cleanly with too few machines or a wrong bus secret', async () => {
  await withFixture({}, async (fixture) => {
    await assert.rejects(
      () => runStagingVoice(voiceOptions(fixture, {
        flyExtra: { machines: [{ id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } }] },
      })),
      /Start at least two cove-staging-voice machines/,
    );
    await assert.rejects(
      () => runStagingVoice(voiceOptions(fixture, {
        credentials: {
          secret: 'wrong-staging-bus-secret',
          channel: FIXTURE_CHANNEL,
          cookies: ['cove_session=cookie-a', 'cove_session=cookie-b'],
        },
      })),
      /bus secret or peer setup is invalid/,
    );
  });
});

test('staging voice fails cleanly when a tunnel is not ready or public internal routes leak', async () => {
  const closed = net.createServer();
  await new Promise((resolve, reject) => {
    closed.once('error', reject);
    closed.listen(0, '127.0.0.1', resolve);
  });
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(() => resolve()));

  await withFixture({}, async (fixture) => {
    await assert.rejects(
      () => runStagingVoice(voiceOptions(fixture, {
        flyExtra: { ports: { aaaaaaaaaa: closedPort, bbbbbbbbbb: closedPort } },
        tunnelReadyAttempts: 1,
        tunnelReadyDelayMs: 10,
      })),
      /private tunnel did not become ready/,
    );
  });

  const leaky = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((resolve, reject) => {
    leaky.once('error', reject);
    leaky.listen(0, '127.0.0.1', resolve);
  });
  try {
    await withFixture({}, async (fixture) => {
      await assert.rejects(
        () => runStagingVoice(voiceOptions(fixture, {
          publicBase: `http://127.0.0.1:${leaky.address().port}`,
        })),
        /public internal routes must be hidden/,
      );
    });
  } finally {
    await new Promise((resolve) => leaky.close(() => resolve()));
  }
});

test('staging voice fails cleanly when a voice socket closes early', async () => {
  await withFixture({ closeOnJoin: true }, async (fixture) => {
    await assert.rejects(
      () => runStagingVoice(voiceOptions(fixture)),
      /first join: socket closed/,
    );
  });
});

test('staging voice fails cleanly on handshake close and event timeouts', async () => {
  const cases = [
    [{ rejectSocket: true }, {}, /ready: socket closed/],
    [{ rejectUpgrade: true }, {}, /ready: socket closed/],
    [{ silentReady: true }, { eventTimeoutMs: 50 }, /ready: timed out/],
    [{ ignoreJoin: true }, { eventTimeoutMs: 50 }, /first join: timed out/],
    [{ dropRtc: true }, { eventTimeoutMs: 50 }, /cross-machine call data: timed out/],
    [{ ignoreLeave: true }, { eventTimeoutMs: 50 }, /cross-machine leave: timed out/],
  ];
  for (const [fixtureOptions, voiceOverrides, pattern] of cases) {
    await withFixture(fixtureOptions, async (fixture) => {
      await assert.rejects(() => runStagingVoice(voiceOptions(fixture, voiceOverrides)), pattern);
    });
  }
});

test('fake fly rejects malformed proxy arguments and reports a busy local port', async () => {
  const malformed = spawnSync(
    process.execPath,
    [fixtureScript, 'proxy', 'bad', 'host', '-a', STAGING_APP],
    { env: { ...process.env, ...fixtureFlyEnv({}, 8787) }, encoding: 'utf8' },
  );
  assert.equal(malformed.status, 2);

  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const port = blocker.address().port;
  try {
    const busy = spawnSync(
      process.execPath,
      [fixtureScript, 'proxy', `${port}:8787`, 'aaaaaaaaaa.vm.cove-staging-voice.internal', '-a', STAGING_APP],
      { env: { ...process.env, ...fixtureFlyEnv({ aaaaaaaaaa: 1 }, 8787) }, encoding: 'utf8' },
    );
    assert.equal(busy.status, 3);
  } finally {
    await new Promise((resolve) => blocker.close(() => resolve()));
  }
});
