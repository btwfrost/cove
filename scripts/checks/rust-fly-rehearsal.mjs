// Smoke check for the isolated Rust Fly rehearsal app.
// Usage: node scripts/checks/rust-fly-rehearsal.mjs [base-url]
// It only talks to the rehearsal URL (default cove-rust-rehearsal.fly.dev)
// and uses its own test accounts; never run it against production.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'playwright';
import WebSocket from 'ws';

const base = (process.argv[2] || process.env.COVE_REHEARSAL_URL || 'https://cove-rust-rehearsal.fly.dev').replace(/\/$/, '');
if (!/cove-rust-rehearsal/.test(base) && !/localhost|127\.0\.0\.1/.test(base)) {
  throw new Error('Refusing to run outside the isolated rehearsal app or localhost: ' + base);
}
const localTarget = /localhost|127\.0\.0\.1/.test(base);
const PASSWORD = 'Rehearsal-Pass-2026!';
const CLEANUP_TIMEOUT = Number(process.env.COVE_REHEARSAL_CLEANUP_TIMEOUT_MS) || 45000;
const OPERATOR = process.env.COVE_REHEARSAL_OPERATOR || 'rehearsal_operator';
const OPERATOR_PASSWORD = process.env.COVE_REHEARSAL_OPERATOR_PASSWORD || PASSWORD;
const suffix = randomBytes(3).toString('hex');
const memberName = `reh_m_${suffix}`;
let passed = 0;
const note = (text) => {
  passed += 1;
  console.log(`ok ${passed} - ${text}`);
};
const shortError = (body) => String(body || '').slice(0, 180).replace(/\s+/g, ' ');

async function registerOrLogin(context, username, password = PASSWORD) {
  let response = await context.post('/api/auth/register', {
    data: { username, displayName: username, email: `${username}@example.test`, password },
  });
  if (response.ok()) {
    const body = await response.json();
    if (body.verify) {
      assert.ok(body.debugCode, 'rehearsal mail debug code is present');
      const verified = await context.post('/api/auth/verify-email', {
        data: { username, code: body.debugCode },
      });
      assert.ok(verified.ok(), `verify ${username}: ${verified.status()}`);
    }
    return;
  }
  assert.equal(response.status(), 409, `register ${username}: ${response.status()}`);
  response = await context.post('/api/auth/login', { data: { username, password } });
  assert.ok(response.ok(), `login ${username}: ${response.status()}`);
}

async function bootstrap(context) {
  const response = await context.get('/api/bootstrap');
  assert.ok(response.ok(), `bootstrap: ${response.status()}`);
  return response.json();
}

async function cleanupLog(message) {
  console.log(`cleanup: ${message}`);
}

async function cleanupAccount(context, user) {
  if (!user) return;
  await cleanupLog('remove member-owned servers');
  const bootResponse = await context.get('/api/bootstrap', {
    timeout: CLEANUP_TIMEOUT,
    failOnStatusCode: false,
  }).catch((error) => {
    throw new Error(`member cleanup bootstrap failed: ${error.message}`);
  });
  if (bootResponse.status() === 401) {
    await cleanupLog('member session already gone');
    return;
  }
  if (!bootResponse.ok()) {
    throw new Error(`member cleanup bootstrap failed: ${bootResponse.status()} ${shortError(await bootResponse.text().catch(() => ''))}`);
  }
  const boot = await bootResponse.json();
  for (const guild of boot.guilds || []) {
    const owned = guild.role === 'owner' || (boot.user && guild.ownerId === boot.user.id);
    if (!owned) continue;
    const started = Date.now();
    const response = await context.delete(`/api/guilds/${guild.id}`, {
      timeout: CLEANUP_TIMEOUT,
      failOnStatusCode: false,
    }).catch((error) => {
      throw new Error(`delete server ${guild.id} failed: ${error.message}`);
    });
    if (![200, 404].includes(response.status())) {
      throw new Error(`delete server ${guild.id} failed: ${response.status()} ${shortError(await response.text().catch(() => ''))}`);
    }
    await cleanupLog(`deleted server ${guild.id} in ${Date.now() - started} ms`);
  }
  await cleanupLog('delete member account');
  const started = Date.now();
  const response = await context.delete('/api/account', {
    data: { password: PASSWORD, confirm: 'DELETE' },
    timeout: CLEANUP_TIMEOUT,
    failOnStatusCode: false,
  }).catch((error) => {
    throw new Error(`delete member account failed: ${error.message}`);
  });
  if (![200, 401].includes(response.status())) {
    throw new Error(`delete member account failed: ${response.status()} ${shortError(await response.text().catch(() => ''))}`);
  }
  await cleanupLog(`deleted member account in ${Date.now() - started} ms`);
}

async function cleanupServer(context, guildId, guildName) {
  if (!guildId) return;
  await cleanupLog(`delete test server ${guildName || guildId}`);
  const started = Date.now();
  const response = await context.delete(`/api/guilds/${guildId}`, {
    timeout: CLEANUP_TIMEOUT,
    failOnStatusCode: false,
  }).catch((error) => {
    throw new Error(`delete test server ${guildId} failed: ${error.message}`);
  });
  if (![200, 404].includes(response.status())) {
    throw new Error(`delete test server ${guildId} failed: ${response.status()} ${shortError(await response.text().catch(() => ''))}`);
  }
  await cleanupLog(`deleted test server ${guildId} in ${Date.now() - started} ms`);
}

async function waitForSocketReady(socket, timeoutMs = 15000) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('WebSocket handshake timed out'));
    }, timeoutMs);
    socket.on('message', (data) => {
      try {
        const frame = JSON.parse(String(data));
        if (frame.type === 'ready') {
          clearTimeout(timer);
          socket.terminate();
          resolve();
        }
      } catch {
        /* ignore non-JSON frames */
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function main() {
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200, 'health status');
  note('Rust health endpoint answers on Fly');

  for (const [pathname, type] of [
    ['/', 'text/html'],
    ['/servers', 'text/html'],
    ['/robots.txt', 'text/plain'],
    ['/sitemap.xml', 'application/xml'],
    ['/manifest.webmanifest', 'application/manifest+json'],
    ['/icon-512.png', 'image/png'],
    ['/admin', 'text/html'],
  ]) {
    const response = await fetch(base + pathname);
    assert.equal(response.status, 200, `${pathname} status`);
    assert.ok((response.headers.get('content-type') || '').includes(type), `${pathname} content type`);
  }
  const worker = await (await fetch(`${base}/service-worker`)).text();
  assert.ok(worker.includes('assetFromNetwork'), 'service worker uses network first for assets');
  assert.ok(!worker.includes('__COVE_BUILD__'), 'service worker build is replaced');
  note('public pages, admin shell, SEO/PWA files and service worker are served');

  const statusResponse = await fetch(`${base}/api/status`);
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.ok(Array.isArray(status.servers) && status.servers.length >= 1, 'status lists servers');
  const regionCodes = status.servers.map((server) => String(server.code || server.region || ''));
  if (!localTarget) {
    assert.ok(regionCodes.includes('iad') && regionCodes.includes('sjc'), 'status lists iad and sjc');
    assert.ok(status.servers.every((server) => server.state === 'up'), 'both rehearsal regions are up');
    if (status.peerNetwork) {
      assert.ok(status.peerNetwork.enabled && status.peerNetwork.answered >= 2 && status.peerNetwork.failed === 0, 'both peers answer');
    }
    note('status API shows both regions up and peer links answered');
  } else {
    note('status API answers on localhost');
  }

  const operator = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const member = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  let operatorUser = null;
  let memberUser = null;
  let createdStarter = null;
  let failure = null;
  try {
    await registerOrLogin(operator, OPERATOR, OPERATOR_PASSWORD);
    const operatorMe = await (await operator.get('/api/me')).json();
    operatorUser = operatorMe.user || operatorMe;
    assert.equal(operatorUser.username, OPERATOR, 'operator login works');

    await registerOrLogin(member, memberName);
    const memberMe = await (await member.get('/api/me')).json();
    memberUser = memberMe.user || memberMe;
    assert.equal(memberUser.username, memberName, 'second account login works');
    note('two isolated rehearsal accounts register and sign in');

    const audit = await operator.get('/api/admin/audit');
    assert.equal(audit.status(), 200, 'operator can read the audit API');
    const denied = await member.get('/api/admin/audit');
    assert.equal(denied.status(), 403, 'normal member is denied the admin API');
    note('operator access is enforced on Fly');

    const created = await operator.post('/api/guilds', {
      data: { name: `Rehearsal ${suffix}` },
    });
    assert.ok(created.ok(), `create rehearsal server: ${created.status()}`);
    const createdBody = await created.json();
    const starter = createdBody.guild || createdBody;
    assert.ok(starter && starter.id, 'created rehearsal server has an id');
    createdStarter = { id: starter.id, name: `Rehearsal ${suffix}` };
    const listed = await operator.patch(`/api/guilds/${starter.id}/directory`, {
      data: { listed: true, blurb: 'Isolated Fly rehearsal server.', tags: ['gaming'] },
    });
    assert.ok(listed.ok() && (await listed.json()).guild, 'server can be listed in the directory');
    const filterHtml = await (await fetch(`${base}/servers?tag=gaming`)).text();
    assert.ok(filterHtml.includes(`/servers/${starter.id}`), 'public tag filter lists the server');
    const joined = await member.post(`/api/directory/${starter.id}/join`, { data: {} });
    assert.ok(joined.ok(), `directory join: ${joined.status()}`);
    const memberBoot = await bootstrap(member);
    assert.ok((memberBoot.guilds || []).some((guild) => guild.id === starter.id), 'joined server appears in bootstrap');
    note('public directory and join work through Fly');

    const memberBootAfter = await bootstrap(member);
    const targetGuild = (memberBootAfter.guilds || []).find((guild) => guild.id === starter.id);
    const channel = targetGuild && (targetGuild.channels || []).find((item) => item.type === 'text' || !item.type);
    if (channel) {
      const sent = await member.post(`/api/channels/${channel.id}/messages`, {
        data: { content: `Fly rehearsal message ${suffix}` },
      });
      assert.ok(sent.ok(), `message send: ${sent.status()}`);
      note('message send works on the joined server');
    }

    const cookies = await operator.storageState();
    const cookieHeader = cookies.cookies
      .filter((cookie) => cookie.name === 'cove_session')
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
    assert.ok(cookieHeader, 'session cookie is present');
    const wsUrl = base.replace(/^http/, 'ws') + '/ws';
    const socket = new WebSocket(wsUrl, { headers: { Cookie: cookieHeader, Origin: base } });
    await waitForSocketReady(socket);
    note('WebSocket gateway gives ready on Fly');

    console.log('regions:', regionCodes.join(', '));
    if (status.peerNetwork) console.log('peer status:', JSON.stringify(status.peerNetwork));
  } catch (error) {
    failure = error;
  }

  const cleanupErrors = [];
  try {
    await cleanupAccount(member, memberUser);
  } catch (error) {
    cleanupErrors.push(error);
    console.error('cleanup error:', error.message);
  }
  try {
    await cleanupServer(operator, createdStarter?.id, createdStarter?.name);
  } catch (error) {
    cleanupErrors.push(error);
    console.error('cleanup error:', error.message);
  }
  await operator.dispose().catch(() => undefined);
  await member.dispose().catch(() => undefined);
  if (failure) throw failure;
  if (cleanupErrors.length) throw cleanupErrors[0];
  await cleanupLog('complete');
  console.log(`rust Fly rehearsal check passed (${passed} checks)`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
