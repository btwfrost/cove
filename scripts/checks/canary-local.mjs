// Exercise the signed-in canary only against the throwaway UI server.
import { spawn } from 'node:child_process';
import { startSelfContainedServer } from './ui/selfContained.mjs';

const server = await startSelfContainedServer();
try {
  const call = async (path, options = {}) => {
    const method = String(options.method ?? 'GET').toUpperCase();
    const headers = {
      ...(options.headers ?? {}),
      ...(method !== 'GET' && method !== 'HEAD' ? { origin: server.base } : {}),
    };
    const response = await fetch(`${server.base}${path}`, { ...options, headers });
    let data = null;
    try { data = await response.json(); } catch { /* no JSON */ }
    return { response, data, cookie: (response.headers.getSetCookie?.() ?? []).map((v) => v.split(';')[0]).join('; ') };
  };
  const account = await call('/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'canary_test', displayName: 'Canary', password: 'test-password-1234', email: 'canary@example.test' }),
  });
  if (account.response.status !== 201) throw new Error(`fixture account failed (${account.response.status})`);
  let cookie = account.cookie;
  if (account.data?.verify) {
    if (!account.data.debugCode) throw new Error('fixture email debug code missing');
    const verified = await call('/api/auth/verify-email', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'canary_test', code: account.data.debugCode }),
    });
    if (verified.response.status !== 200) throw new Error('fixture verification failed');
    cookie = verified.cookie;
  }
  if (!cookie) throw new Error('fixture session missing');
  const boot = await call('/api/bootstrap', { headers: { cookie } });
  const guildId = boot.data?.guilds?.[0]?.id;
  if (!guildId) throw new Error('fixture server missing');
  const channel = await call(`/api/guilds/${guildId}/channels`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Canary voice', type: 'voice' }),
  });
  if (channel.response.status !== 201 || !channel.data?.channel?.id) throw new Error('fixture channel failed');
  const child = spawn(process.execPath, ['scripts/checks/canary.mjs'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      CANARY_BASE: server.base,
      CANARY_REQUIRE_SIGNED_IN: '1',
      CANARY_COOKIE: cookie,
      CANARY_VOICE_CHANNEL: channel.data.channel.id,
    },
  });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status) => resolve(status ?? 1));
  });
  if (code !== 0) throw new Error('the signed-in canary failed');
} finally {
  await server.stop();
}
