// Failure-path tests for the guarded staging setup and cleanup commands.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { STAGING_APP } from './staging-voice-constants.mjs';
import { fixtureFlyEnv } from './staging-voice-fake-fly.mjs';
import { withMockApi } from './staging-voice-mock-api.mjs';
import { runStagingSetup } from './staging-voice-setup.mjs';
import { runStagingClean } from './staging-voice-clean.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureScript = path.join(here, 'staging-voice-fake-fly.mjs');
const cleanCli = path.join(here, 'staging-voice-clean.mjs');

async function runSetupCase(apiOptions = {}, flyExtra = {}, envExtra = {}) {
  return withMockApi(apiOptions, async (api) => {
    const logs = [];
    const errors = [];
    const code = await runStagingSetup({
      base: api.base,
      fly: process.execPath,
      flyPrefix: [fixtureScript],
      env: { ...process.env, ...fixtureFlyEnv({}, 8787, flyExtra), ...envExtra },
      remotePort: 8787,
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
    });
    return { code, logs, errors, accounts: api.accounts, guilds: api.guilds };
  });
}

async function runCleanCase(apiOptions = {}, flyExtra = {}) {
  return withMockApi(apiOptions, async (api) => {
    const logs = [];
    const errors = [];
    const code = await runStagingClean({
      base: api.base,
      fly: process.execPath,
      flyPrefix: [fixtureScript],
      env: { ...process.env, ...fixtureFlyEnv({}, 8787, flyExtra) },
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
    });
    return { code, logs, errors };
  });
}

test('setup refuses bad config, machine start failure, SSH failures and unsafe databases', async () => {
  const cases = [
    [{ siteOrigin: 'https://other.example' }, {}, /does not match/],
    [{ turnstileSiteKey: 'key' }, {}, /Turnstile enabled/],
    [{ emailSignup: true }, {}, /email sign-up enabled/],
    [{}, {
      machines: [
        { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
        { id: 'bbbbbbbbbb', state: 'stopped', image_ref: { repository: STAGING_APP } },
      ],
      failStart: true,
    }, /Could not start staging machine/],
    [{}, { failSsh: true }, /Cannot read the staging bus secret/],
    [{}, { failCleanSsh: true }, /Cannot clean stale staging test data/],
    [{}, { sameDb: true }, /Staging database matches production database/],
    [{}, { failProdDbId: true }, /Cannot verify that staging uses a separate database from production/],
    [{}, { failStagingDbId: true }, /Cannot read the staging database identity/],
  ];
  for (const [apiOptions, flyExtra, pattern] of cases) {
    const result = await runSetupCase(apiOptions, flyExtra);
    assert.equal(result.code, 1);
    assert.match(result.errors.join('\n'), pattern);
    assert.equal(result.accounts.size, 0);
  }
});

test('setup accepts a pinned production database identity hash without production Fly access', async () => {
  let result = await runSetupCase({ failRegister: true }, { failProdDbId: true }, {
    PRODUCTION_DB_IDENTITY_HASH: 'b'.repeat(64),
  });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not create staging test account a/);

  result = await runSetupCase({}, { failProdDbId: true }, {
    PRODUCTION_DB_IDENTITY_HASH: 'a'.repeat(64),
  });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Staging database matches production database/);

  result = await runSetupCase({}, {}, { PRODUCTION_DB_IDENTITY_HASH: 'not-a-hash' });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /PRODUCTION_DB_IDENTITY_HASH must be a 64-character SHA-256 hex value/);
});

test('setup uses a separate production token when one is set', async () => {
  const flyExtra = { requireProdToken: 'prod-token' };
  let result = await runSetupCase({ failRegister: true }, flyExtra, {
    FLY_API_TOKEN: 'staging-token',
    FLY_PRODUCTION_API_TOKEN: 'prod-token',
  });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not create staging test account a/);

  result = await runSetupCase({ failRegister: true }, flyExtra, { FLY_API_TOKEN: 'staging-token' });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot verify that staging uses a separate database from production/);
});

test('setup removes stale test data before creating new data', async () => {
  const result = await runSetupCase({ failRegister: true }, {
    cleanResult: {
      before: { users: 1, guilds: 1 },
      deleted: { users: 1, guilds: 1 },
      after: { users: 0, guilds: 0 },
    },
  });
  assert.equal(result.code, 1);
  assert.match(result.logs.join('\n'), /stale staging test data removed/);
  assert.match(result.errors.join('\n'), /Could not create staging test account a/);
});

test('setup fails cleanly when registration, server, channel, invite or join fails', async () => {
  const cases = [
    [{ failRegister: true }, /Could not create staging test account a \(500\)/, false],
    [{ failGuild: true }, /Could not create staging server \(500\)/, false],
    [{ failChannel: true }, /Could not create staging voice channel \(500\)/, true],
    [{ failInvite: true }, /Could not invite the second staging account \(500\)/, true],
    [{ failJoin: true }, /The second staging account could not join \(500\)/, true],
  ];
  for (const [apiOptions, pattern, cleaned] of cases) {
    const result = await runSetupCase(apiOptions);
    assert.equal(result.code, 1);
    assert.match(result.errors.join('\n'), pattern);
    assert.equal(result.accounts.size, 0);
    assert.equal(result.guilds.size, 0);
    if (cleaned) assert.match(result.logs.join('\n'), /staging test data removed/);
  }
});

test('setup removes accounts created by a pending email verification response', async () => {
  const result = await runSetupCase({ verifyRegister: true }, {
    cleanResult: {
      before: { users: 1, guilds: 0 },
      deleted: { users: 1, guilds: 0 },
      after: { users: 0, guilds: 0 },
    },
  });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /email verification/);
  assert.match(result.logs.join('\n'), /staging test data removed/);
  assert.equal(result.accounts.size, 0);
});

test('setup reports cleanup failures and never hides expired sessions or leftover data', async () => {
  const cases = [
    [{ failGuild: true, bootstrap401: true }, /bootstrap returned 401/],
    [{ failGuild: true, accountDelete401: true }, /account delete returned 401/],
    [{ failGuild: true, failAccountDelete: true }, /account delete returned 500/],
    [{ failChannel: true, failGuildDelete: true }, /server delete returned 500/],
  ];
  for (const [apiOptions, pattern] of cases) {
    const result = await runSetupCase(apiOptions);
    assert.equal(result.code, 1);
    assert.match(result.errors.join('\n'), pattern);
    assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);
  }

  let result = await runSetupCase({ failGuild: true }, { countResult: { users: 1, guilds: 1 } });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /staging database still has 1 test users and 1 test servers/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failGuild: true }, { failCountSsh: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot verify staging test data removal over Fly/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);
});

test('cleanup command needs confirmation and removes stale data safely', async () => {
  const env = { ...process.env };
  delete env.STAGING_CLEAN_CONFIRM;
  const missing = spawnSync(process.execPath, [cleanCli], { env, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /STAGING_CLEAN_CONFIRM=cove-staging-voice/);

  let result = await runCleanCase({}, {
    cleanResult: {
      before: { users: 2, guilds: 3 },
      deleted: { users: 2, guilds: 3 },
      after: { users: 0, guilds: 0 },
    },
  });
  assert.equal(result.code, 0);
  assert.match(result.logs.join('\n'), /removed 2 test users and 3 test servers/);
  assert.match(result.logs.join('\n'), /staging test data is clean/);

  const failures = [
    [{ siteOrigin: 'https://other.example' }, {}, /does not match/],
    [{}, { sameDb: true }, /Staging database matches production database/],
    [{}, { failProdDbId: true }, /Cannot verify that staging uses a separate database from production/],
    [{}, { failCleanSsh: true }, /Cannot clean stale staging test data/],
    [{}, { countResult: { users: 1, guilds: 0 } }, /Staging database still has 1 test users and 0 test servers/],
    [{}, { failCountSsh: true }, /Cannot verify staging test data removal over Fly/],
  ];
  for (const [apiOptions, flyExtra, pattern] of failures) {
    result = await runCleanCase(apiOptions, flyExtra);
    assert.equal(result.code, 1);
    assert.match(result.errors.join('\n'), pattern);
  }
});
