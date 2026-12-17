// Failure-path tests for the guarded staging setup and cleanup commands.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { STAGING_APP } from './staging-voice-core.mjs';
import { fixtureFlyEnv } from './staging-voice-fake-fly.mjs';
import { runStagingSetup } from './staging-voice-setup.mjs';
import { runStagingClean } from './staging-voice-clean.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureScript = path.join(here, 'staging-voice-fake-fly.mjs');
const cleanCli = path.join(here, 'staging-voice-clean.mjs');

function createMockApi(options = {}) {
  const accounts = new Map();
  const guilds = new Map();
  let nextId = 1;
  let base = '';
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    } catch {
      body = {};
    }
    const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((part) => part.startsWith('cove_session=')) ?? '';
    const account = [...accounts.values()].find((entry) => entry.cookie === cookie);
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && pathname === '/api/config') {
      return send(200, {
        siteOrigin: options.siteOrigin ?? base,
        turnstileSiteKey: options.turnstileSiteKey ?? '',
        emailSignup: options.emailSignup ?? false,
      });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      if (options.failRegister) return send(500, { error: 'fail' });
      const cookieValue = `cove_session=${body.username}`;
      accounts.set(body.username, { username: body.username, password: body.password, cookie: cookieValue });
      return send(201, { ok: true }, { 'set-cookie': `${cookieValue}; Path=/; HttpOnly` });
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      if (options.loginStillExists) return send(200, { ok: true });
      const entry = accounts.get(body.username);
      const ok = Boolean(entry && entry.password === body.password);
      return send(ok ? 200 : 401, { ok });
    }
    if (req.method === 'POST' && pathname === '/api/guilds') {
      if (!account) return send(401, { error: 'auth' });
      if (options.failGuild) return send(500, { error: 'fail' });
      const id = `g${nextId++}`;
      guilds.set(id, { id, owner: account.cookie, members: new Set([account.cookie]) });
      return send(201, { guild: { id } });
    }
    const channelMatch = /^\/api\/guilds\/([^/]+)\/channels$/.exec(pathname);
    if (req.method === 'POST' && channelMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failChannel) return send(500, { error: 'fail' });
      return send(201, { channel: { id: `c${nextId++}` } });
    }
    const inviteMatch = /^\/api\/guilds\/([^/]+)\/invite$/.exec(pathname);
    if (req.method === 'POST' && inviteMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failInvite) return send(500, { error: 'fail' });
      return send(200, { code: 'invite-code' });
    }
    const joinMatch = /^\/api\/invites\/([^/]+)$/.exec(pathname);
    if (req.method === 'POST' && joinMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failJoin) return send(500, { error: 'fail' });
      for (const guild of guilds.values()) guild.members.add(account.cookie);
      return send(200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      if (options.bootstrap401) return send(401, { error: 'auth' });
      if (!account) return send(401, { error: 'auth' });
      const visible = [...guilds.values()].filter(
        (guild) => guild.owner === account.cookie || guild.members.has(account.cookie),
      );
      return send(200, { guilds: visible.map((guild) => ({ id: guild.id, name: 'Staging Voice Mock' })) });
    }
    const guildMatch = /^\/api\/guilds\/([^/]+)$/.exec(pathname);
    if (req.method === 'DELETE' && guildMatch) {
      if (!account) return send(401, { error: 'auth' });
      if (options.failGuildDelete) return send(500, { error: 'fail' });
      const guild = guilds.get(guildMatch[1]);
      if (!guild) return send(404, { error: 'not found' });
      if (guild.owner !== account.cookie) return send(403, { error: 'forbidden' });
      guilds.delete(guild.id);
      return send(200, { ok: true });
    }
    if (req.method === 'DELETE' && pathname === '/api/account') {
      if (options.accountDelete401) return send(401, { error: 'auth' });
      if (!account) return send(401, { error: 'auth' });
      if (options.failAccountDelete) return send(500, { error: 'fail' });
      if ([...guilds.values()].some((guild) => guild.owner === account.cookie)) {
        return send(409, { error: 'owns server' });
      }
      accounts.delete(account.username);
      return send(200, { ok: true });
    }
    return send(404, { error: 'not found' });
  });
  return {
    accounts,
    guilds,
    get base() {
      return base;
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      base = `http://127.0.0.1:${server.address().port}`;
      return base;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function withMockApi(apiOptions, run) {
  const api = createMockApi(apiOptions);
  await api.listen();
  try {
    return await run(api);
  } finally {
    await api.close();
  }
}

async function runSetupCase(apiOptions = {}, flyExtra = {}) {
  return withMockApi(apiOptions, async (api) => {
    const logs = [];
    const errors = [];
    const code = await runStagingSetup({
      base: api.base,
      fly: process.execPath,
      flyPrefix: [fixtureScript],
      env: { ...process.env, ...fixtureFlyEnv({}, 8787, flyExtra) },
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
  let result = await runSetupCase({ siteOrigin: 'https://other.example' });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /does not match/);

  result = await runSetupCase({ turnstileSiteKey: 'key' });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Turnstile enabled/);

  result = await runSetupCase({ emailSignup: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /email sign-up enabled/);

  result = await runSetupCase({}, {
    machines: [
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'bbbbbbbbbb', state: 'stopped', image_ref: { repository: STAGING_APP } },
    ],
    failStart: true,
  });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not start staging machine/);

  result = await runSetupCase({}, { failSsh: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot read the staging bus secret/);

  result = await runSetupCase({}, { failCleanSsh: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot clean stale staging test data/);

  result = await runSetupCase({}, { sameDb: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Staging database matches production database/);
  assert.equal(result.accounts.size, 0);

  result = await runSetupCase({}, { failProdDbId: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot verify that staging uses a separate database from production/);

  result = await runSetupCase({}, { failStagingDbId: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot read the staging database identity/);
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
  let result = await runSetupCase({ failRegister: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not create staging test account a \(500\)/);
  assert.equal(result.accounts.size, 0);

  result = await runSetupCase({ failGuild: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not create staging server \(500\)/);
  assert.equal(result.accounts.size, 0);

  result = await runSetupCase({ failChannel: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not create staging voice channel \(500\)/);
  assert.equal(result.accounts.size, 0);
  assert.equal(result.guilds.size, 0);
  assert.match(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failInvite: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Could not invite the second staging account \(500\)/);
  assert.equal(result.accounts.size, 0);
  assert.equal(result.guilds.size, 0);
  assert.match(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failJoin: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /The second staging account could not join \(500\)/);
  assert.equal(result.accounts.size, 0);
  assert.equal(result.guilds.size, 0);
  assert.match(result.logs.join('\n'), /staging test data removed/);
});

test('setup reports cleanup failures and never hides expired sessions or leftover data', async () => {
  let result = await runSetupCase({ failGuild: true, bootstrap401: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /bootstrap returned 401/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failGuild: true, accountDelete401: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /account delete returned 401/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failGuild: true, failAccountDelete: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /account delete returned 500/);
  assert.match(result.errors.join('\n'), /still exists/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failGuild: true, loginStillExists: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /still exists/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failChannel: true, failGuildDelete: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /server delete returned 500/);
  assert.match(result.errors.join('\n'), /account delete returned 409/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failGuild: true }, { countResult: { users: 1, guilds: 1 } });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /staging database still has 1 test users and 1 test servers/);
  assert.doesNotMatch(result.logs.join('\n'), /staging test data removed/);

  result = await runSetupCase({ failGuild: true }, { failCountSsh: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot verify staging test data removal over Fly SSH/);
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

  result = await runCleanCase({ siteOrigin: 'https://other.example' });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /does not match/);

  result = await runCleanCase({}, { sameDb: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Staging database matches production database/);

  result = await runCleanCase({}, { failProdDbId: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot verify that staging uses a separate database from production/);

  result = await runCleanCase({}, { failCleanSsh: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot clean stale staging test data/);

  result = await runCleanCase({}, { countResult: { users: 1, guilds: 0 } });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Staging database still has 1 test users and 0 test servers/);

  result = await runCleanCase({}, { failCountSsh: true });
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /Cannot verify staging test data removal over Fly SSH/);
});
