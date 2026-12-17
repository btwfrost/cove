// End-to-end fixture for staging-voice-core.mjs: local HTTP and WebSocket
// servers stand in for two Fly machines, with a fake flyctl proxy.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runStagingVoice, STAGING_APP } from './staging-voice-core.mjs';
import {
  FIXTURE_CHANNEL,
  FIXTURE_SECRET,
  startStagingFixture,
} from './staging-voice-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeFly = path.join(here, 'staging-voice-fake-fly.mjs');

async function runFixture({ remotePort = 8787, expectedRemote = 8787 } = {}) {
  const fixture = await startStagingFixture();
  const logs = [];
  try {
    await runStagingVoice({
      app: STAGING_APP,
      publicBase: fixture.publicBase,
      remotePort,
      fly: process.execPath,
      flyPrefix: [fakeFly],
      env: {
        ...process.env,
        STAGING_TEST_PORTS: JSON.stringify(fixture.ports),
        STAGING_TEST_EXPECT_REMOTE: String(expectedRemote),
      },
      credentials: {
        secret: FIXTURE_SECRET,
        channel: FIXTURE_CHANNEL,
        cookies: ['cove_session=cookie-a', 'cove_session=cookie-b'],
      },
      log: (line) => logs.push(line),
    });
    assert.ok(logs.some((line) => line.includes('public internal routes are hidden')));
    assert.ok(logs.some((line) => line.includes('two distinct Fly machines answer through private tunnels')));
    assert.ok(logs.some((line) => line.includes('voice join, call data and leave cross the two machines')));
  } finally {
    await fixture.close();
  }
}

test('staging voice flow runs end to end through local tunnels and sockets', async () => {
  await runFixture();
});

test('staging voice flow uses a configured remote tunnel port', async () => {
  await runFixture({ remotePort: 9000, expectedRemote: 9000 });
});
