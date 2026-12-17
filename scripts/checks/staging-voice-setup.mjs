// Create temporary staging test data, run the live staging voice check, and
// remove the data again. Guarded by an explicit confirmation value.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRemotePort, runStagingVoice } from './staging-voice-core.mjs';
import { STAGING_APP, STAGING_PUBLIC } from './staging-voice-constants.mjs';
import { ensureMachines, readBusSecret } from './staging-voice-fly.mjs';
import { assertSeparateDatabase, cleanStaleData, countStaleData } from './staging-voice-db.mjs';
import { apiCall, assertStagingConfig, redact } from './staging-voice-shared.mjs';

const CONFIRM = 'cove-staging-voice';

export async function runStagingSetup({
  base = STAGING_PUBLIC,
  fly = process.env.FLYCTL_PATH || 'flyctl',
  flyPrefix = [],
  env = process.env,
  remotePort = parseRemotePort(env.STAGING_APP_PORT),
  log = (line) => console.log(line),
  error = (line) => console.error(line),
} = {}) {
  const flyOptions = { fly, flyPrefix, env };
  const call = (method, route, options) => apiCall(base, method, route, options);
  let accounts = [];
  let password = '';
  let secret = '';
  let exitCode = 0;
  const secretValues = () => [
    secret,
    password,
    ...accounts.flatMap((account) => [account.cookie, account.cookie.replace(/^cove_session=/, '')]),
  ];

  async function cleanup() {
    const problems = [];
    // Each new account owns a personal server, so remove every server it can
    // see before deleting the account.
    for (const account of accounts) {
      const boot = await call('GET', '/api/bootstrap', { cookie: account.cookie }).catch(() => ({ status: 0, data: null }));
      if (boot.status === 200) {
        for (const guild of boot.data?.guilds ?? []) {
          const res = await call('DELETE', `/api/guilds/${guild.id}`, { cookie: account.cookie }).catch(() => ({ status: 0 }));
          if (![200, 204, 403, 404].includes(res.status)) problems.push(`server delete returned ${res.status}`);
        }
      } else {
        problems.push(`bootstrap returned ${boot.status}`);
      }
    }
    for (const account of accounts) {
      const res = await call('DELETE', '/api/account', {
        cookie: account.cookie,
        body: { password, confirm: 'DELETE' },
      }).catch(() => ({ status: 0 }));
      if (![200, 204].includes(res.status)) problems.push(`account delete returned ${res.status}`);
      const check = await call('POST', '/api/auth/login', {
        body: { username: account.username, password },
      }).catch(() => ({ status: 0 }));
      if (check.status === 200) problems.push(`account ${account.username} still exists`);
      else if (![401, 403].includes(check.status)) problems.push(`account verification returned ${check.status}`);
    }
    return problems;
  }

  try {
    await assertStagingConfig(base);
    await ensureMachines(flyOptions);
    assertSeparateDatabase(flyOptions);
    secret = readBusSecret(flyOptions);
    const stale = cleanStaleData(flyOptions);
    if ((stale.deleted?.users ?? 0) > 0 || (stale.deleted?.guilds ?? 0) > 0) {
      log('ok   stale staging test data removed');
    }
    const suffix = crypto.randomBytes(2).toString('hex');
    password = crypto.randomBytes(18).toString('base64url');

    async function register(label) {
      const username = `staging_voice_${label}${suffix}`;
      const out = await call('POST', '/api/auth/register', {
        body: {
          username,
          displayName: `Staging Voice ${label}`,
          password,
          turnstileToken: 'x',
        },
      });
      if ((out.status !== 201 && out.status !== 200) || !out.cookie) {
        throw new Error(`Could not create staging test account ${label} (${out.status}).`);
      }
      if (out.data?.verify) throw new Error('Staging asked for email verification; setup needs email sign-up off.');
      const account = { username, cookie: out.cookie };
      accounts.push(account);
      return account;
    }

    const a = await register('a');
    const b = await register('b');

    const guild = await call('POST', '/api/guilds', {
      cookie: a.cookie,
      body: { name: `Staging Voice ${suffix}`, iconColor: '#3ee0bb' },
    });
    if (guild.status !== 201) throw new Error(`Could not create staging server (${guild.status}).`);
    const guildId = guild.data?.guild?.id ?? guild.data?.id;
    if (!guildId) throw new Error('Staging server id is missing.');

    const channel = await call('POST', `/api/guilds/${guildId}/channels`, {
      cookie: a.cookie,
      body: { name: 'Voice', type: 'voice' },
    });
    if (channel.status !== 201) throw new Error(`Could not create staging voice channel (${channel.status}).`);
    const channelId = channel.data?.channel?.id;
    if (!channelId) throw new Error('Staging voice channel id is missing.');

    const invite = await call('POST', `/api/guilds/${guildId}/invite`, { cookie: a.cookie, body: {} });
    const code = invite.data?.code ?? invite.data?.invite?.code;
    if (!code) throw new Error(`Could not invite the second staging account (${invite.status}).`);
    const joined = await call('POST', `/api/invites/${code}`, { cookie: b.cookie, body: {} });
    if (![200, 201].includes(joined.status)) {
      throw new Error(`The second staging account could not join (${joined.status}).`);
    }
    log('ok   staging test accounts, server and voice channel are ready');

    await runStagingVoice({
      app: STAGING_APP,
      publicBase: base,
      remotePort,
      fly,
      flyPrefix,
      env,
      credentials: { secret, channel: channelId, cookies: [a.cookie, b.cookie] },
      log,
    });
  } catch (err) {
    error(`staging setup failed: ${redact(err instanceof Error ? err.message : String(err), secretValues())}`);
    exitCode = 1;
  } finally {
    const problems = await cleanup();
    if (accounts.length) {
      try {
        const remaining = countStaleData(flyOptions);
        if ((remaining.users ?? 0) > 0 || (remaining.guilds ?? 0) > 0) {
          problems.push(`staging database still has ${remaining.users} test users and ${remaining.guilds} test servers`);
        }
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (problems.length) {
      error(`staging cleanup failed: ${redact(problems.join('; '), secretValues())}`);
      exitCode = 1;
    } else if (accounts.length) {
      log('ok   staging test data removed');
    }
  }
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.STAGING_SETUP_CONFIRM !== CONFIRM) {
    console.error('Set STAGING_SETUP_CONFIRM=cove-staging-voice to create and remove temporary staging test data.');
    process.exit(1);
  }
  let remotePort;
  try {
    remotePort = parseRemotePort(process.env.STAGING_APP_PORT);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const code = await runStagingSetup({ remotePort });
  process.exit(code);
}
