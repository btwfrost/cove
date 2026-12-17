// Create and remove temporary staging accounts, server and voice channel.
import crypto from 'node:crypto';
import { apiCall } from './staging-voice-shared.mjs';
import { cleanStaleData, countStaleData } from './staging-voice-db.mjs';

export function createStagingProvisioner({ base, log = () => {} }) {
  const call = (method, route, options) => apiCall(base, method, route, options);
  const accounts = [];
  let password = '';
  let createdCount = 0;
  let suffix = '';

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
    if (out.status !== 201 && out.status !== 200) {
      throw new Error(`Could not create staging test account ${label} (${out.status}).`);
    }
    createdCount += 1;
    if (out.cookie) accounts.push({ username, cookie: out.cookie });
    if (out.data?.verify) throw new Error('Staging asked for email verification; setup needs email sign-up off.');
    if (!out.cookie) throw new Error(`Staging did not return a session for test account ${label}.`);
    return accounts.at(-1);
  }

  async function provision() {
    suffix = crypto.randomBytes(2).toString('hex');
    password = crypto.randomBytes(18).toString('base64url');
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
    return { accounts: [...accounts], password, channelId };
  }

  async function cleanup(flyOptions) {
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
    }
    if (createdCount > 0) {
      const pending = createdCount - accounts.length;
      if (pending > 0 || problems.length > 0) {
        try {
          cleanStaleData(flyOptions);
        } catch (err) {
          problems.push(err instanceof Error ? err.message : String(err));
        }
      }
      try {
        const remaining = countStaleData(flyOptions);
        if ((remaining.users ?? 0) > 0 || (remaining.guilds ?? 0) > 0) {
          problems.push(`staging database still has ${remaining.users} test users and ${remaining.guilds} test servers`);
        }
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    return problems;
  }

  return {
    provision,
    cleanup,
    get accounts() {
      return accounts;
    },
    get password() {
      return password;
    },
    get createdCount() {
      return createdCount;
    },
  };
}
