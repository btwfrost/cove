// Read-only Node rollback check against a database that Rust migrated and
// wrote during the rehearsal. Run a local Node server against that database
// first, then:
//   COVE_ROLLBACK_BASE=http://127.0.0.1:PORT \
//   COVE_ROLLBACK_USER=own_... COVE_ROLLBACK_PASSWORD=... \
//   [COVE_ROLLBACK_OPERATOR=... COVE_ROLLBACK_OPERATOR_PASSWORD=...] \
//   COVE_ROLLBACK_MARKER="report target <suffix>" \
//   node scripts/checks/rust-node-rollback.mjs
// It only reads: health, login, bootstrap, channel messages, operator reports
// and the users CSV. Stop Rust machines before pointing Node at the database.
import assert from 'node:assert/strict';
import { request } from 'playwright';
import WebSocket from 'ws';

const base = String(process.env.COVE_ROLLBACK_BASE || '').trim().replace(/\/$/, '');
const username = String(process.env.COVE_ROLLBACK_USER || '').trim();
const password = String(process.env.COVE_ROLLBACK_PASSWORD || '');
const operatorUsername = String(process.env.COVE_ROLLBACK_OPERATOR || '').trim();
const operatorPassword = String(process.env.COVE_ROLLBACK_OPERATOR_PASSWORD || '');
const marker = String(process.env.COVE_ROLLBACK_MARKER || '').trim();
assert.ok(base, 'COVE_ROLLBACK_BASE is required');
assert.ok(username && password, 'COVE_ROLLBACK_USER and COVE_ROLLBACK_PASSWORD are required');

let checks = 0;
const note = (message) => {
  checks += 1;
  console.log(`ok ${checks} - ${message}`);
};

async function login(name, secret) {
  const context = await request.newContext({ baseURL: base, extraHTTPHeaders: { origin: base } });
  const response = await context.post('/api/auth/login', { data: { username: name, password: secret } });
  assert.ok(response.ok(), `Node login for ${name}: ${response.status()}`);
  return context;
}

const started = Date.now();
const health = await fetch(`${base}/api/health`);
assert.equal(health.status, 200, 'Node health status');
note('Node server answers health on the Rust-migrated database');

const user = await login(username, password);
const operator = operatorUsername && operatorPassword ? await login(operatorUsername, operatorPassword) : null;
try {
  const meResponse = await user.get('/api/me');
  assert.ok(meResponse.ok(), `Node /api/me: ${meResponse.status()}`);
  const me = await meResponse.json();
  assert.equal((me.user || me).username, username, 'Node login keeps the Rust account');
  note('Node login and /api/me accept the Rust-created account');

  const bootResponse = await user.get('/api/bootstrap');
  assert.ok(bootResponse.ok(), `Node bootstrap: ${bootResponse.status()}`);
  const boot = await bootResponse.json();
  const guilds = Array.isArray(boot.guilds) ? boot.guilds : [];
  assert.ok(guilds.length > 0, 'Node bootstrap lists the Rust-created server');
  let foundMessage = false;
  let channelId = '';
  for (const guild of guilds) {
    for (const channel of guild.channels || []) {
      if (channel.type && channel.type !== 'text' && channel.type !== 'forum') continue;
      const response = await user.get(`/api/channels/${channel.id}/messages`);
      if (!response.ok()) continue;
      const body = await response.json();
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (!marker || messages.some((message) => String(message.content || '').includes(marker))) {
        foundMessage = true;
        channelId = channel.id;
        break;
      }
    }
    if (foundMessage) break;
  }
  assert.ok(foundMessage, `Node can read the Rust-written message${marker ? ` "${marker}"` : ''}`);
  assert.ok(channelId, 'Node found the rehearsal channel');
  note('Node bootstrap and channel history read the Rust-written server and messages');

  if (operator) {
    const reportsResponse = await operator.get('/api/reports');
    assert.ok(reportsResponse.ok(), `Node operator reports: ${reportsResponse.status()}`);
    const reportsBody = await reportsResponse.json();
    const reports = Array.isArray(reportsBody.reports) ? reportsBody.reports : [];
    assert.ok(reports.length > 0, 'Node operator reports list is populated');
    if (marker) {
      const noteText = `Browser rehearsal report`;
      assert.ok(
        reports.some((report) => String(report.note || '').includes(noteText)),
        'Node operator reports include the Rust-created report',
      );
    }
    const csv = await operator.get('/api/admin/users.csv');
    assert.ok(csv.ok(), `Node users CSV: ${csv.status()}`);
    note('Node operator report list and users CSV read the Rust-written moderation data');

    const cookies = await operator.storageState();
    const cookieHeader = cookies.cookies
      .filter((cookie) => cookie.name === 'cove_session')
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
    const wsUrl = `${base.replace(/^http/, 'ws')}/ws`;
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(wsUrl, { headers: { Cookie: cookieHeader, Origin: base } });
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error('Node WebSocket handshake timed out'));
      }, 15000);
      socket.on('message', (data) => {
        try {
          const frame = JSON.parse(String(data));
          if (frame.type === 'ready') {
            clearTimeout(timer);
            socket.close();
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
    note('Node WebSocket gateway gives ready with the migrated session');
  }
  console.log(`Node rollback read check passed (${checks} checks in ${Date.now() - started} ms)`);
} finally {
  await user.dispose().catch(() => undefined);
  if (operator) await operator.dispose().catch(() => undefined);
}
