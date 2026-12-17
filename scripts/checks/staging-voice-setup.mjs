// Create temporary staging test data, run the live staging voice check, and
// remove the data again. Guarded by an explicit confirmation value.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  parseRemotePort,
  runStagingVoice,
  STAGING_APP,
  STAGING_PUBLIC,
} from './staging-voice-core.mjs';

const CONFIRM = 'cove-staging-voice';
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

const fly = process.env.FLYCTL_PATH || 'flyctl';
const BASE = STAGING_PUBLIC;
const APP = STAGING_APP;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method, route, { body, cookie } = {}) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: {
      origin: BASE,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const cookieHeader = (res.headers.getSetCookie?.() ?? [])
    .map((value) => value.split(';')[0])
    .join('; ');
  return { status: res.status, data, cookie: cookieHeader };
}

function flyRun(args) {
  return spawnSync(fly, args, { encoding: 'utf8', env: process.env });
}

async function ensureMachines() {
  const list = flyRun(['machines', 'list', '-a', APP, '--json']);
  if (list.status !== 0) throw new Error('Cannot list staging machines. Check Fly access.');
  let machines;
  try {
    machines = JSON.parse(list.stdout);
  } catch {
    throw new Error('Cannot read the staging machine list.');
  }
  if (!Array.isArray(machines) || machines.length < 2) {
    throw new Error('Staging needs at least two machines.');
  }
  for (const machine of machines.filter((entry) => entry.state !== 'started')) {
    const started = flyRun(['machine', 'start', machine.id, '-a', APP]);
    if (started.status !== 0) throw new Error(`Could not start staging machine ${machine.id}.`);
  }
  for (let i = 0; i < 60; i += 1) {
    const poll = flyRun(['machines', 'list', '-a', APP, '--json']);
    if (poll.status === 0) {
      try {
        const current = JSON.parse(poll.stdout);
        if (current.filter((entry) => entry.state === 'started').length >= 2) return;
      } catch {
        /* try again */
      }
    }
    await wait(2000);
  }
  throw new Error('Two staging machines did not start in time.');
}

function readBusSecret() {
  const ssh = flyRun(['ssh', 'console', '-a', APP, '-C', 'printenv COVE_BUS_SECRET']);
  if (ssh.status !== 0) throw new Error('Cannot read the staging bus secret over Fly SSH.');
  const secret = String(ssh.stdout).trim().split(/\r?\n/).pop().trim();
  if (secret.length < 16) throw new Error('The staging bus secret is missing or too short.');
  return secret;
}

let accounts = [];
let password = '';
let secret = '';
let exitCode = 0;

function redact(text) {
  let out = String(text);
  const values = [secret, password, ...accounts.flatMap((account) => [account.cookie, account.cookie.replace(/^cove_session=/, '')])];
  for (const value of values) {
    if (value) out = out.split(value).join('[redacted]');
  }
  return out;
}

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
    } else if (boot.status !== 401) {
      problems.push(`bootstrap returned ${boot.status}`);
    }
  }
  for (const account of accounts) {
    const res = await call('DELETE', '/api/account', {
      cookie: account.cookie,
      body: { password, confirm: 'DELETE' },
    }).catch(() => ({ status: 0 }));
    if (![200, 204, 401].includes(res.status)) problems.push(`account delete returned ${res.status}`);
  }
  return problems;
}

try {
  const config = await call('GET', '/api/config');
  if (config.status !== 200 || config.data?.siteOrigin !== BASE) {
    throw new Error('Staging config does not match cove-staging-voice.fly.dev.');
  }
  if (config.data?.turnstileSiteKey) throw new Error('Staging has Turnstile enabled; setup needs it off.');
  if (config.data?.emailSignup) throw new Error('Staging has email sign-up enabled; setup needs it off.');
  await ensureMachines();
  secret = readBusSecret();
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
  console.log('ok   staging test accounts, server and voice channel are ready');

  await runStagingVoice({
    app: APP,
    publicBase: BASE,
    remotePort,
    fly,
    env: process.env,
    credentials: { secret, channel: channelId, cookies: [a.cookie, b.cookie] },
  });
} catch (error) {
  console.error(`staging setup failed: ${redact(error instanceof Error ? error.message : String(error))}`);
  exitCode = 1;
} finally {
  const problems = await cleanup();
  if (problems.length) {
    console.error(`staging cleanup failed: ${redact(problems.join('; '))}`);
    exitCode = 1;
  } else if (accounts.length) {
    console.log('ok   staging test data removed');
  }
}
process.exit(exitCode);
