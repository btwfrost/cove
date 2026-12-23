// Sends the same config and signed-in account requests to the Node server and
// the Rust server against one database and compares statuses and JSON bodies.
// Run `cargo test` in rust/ first so the Rust binary and schema exist.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const source = String(process.env.DATABASE_URL ?? '').trim();
if (!source) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(source);
if (!local && process.env.COVE_MIGRATION_TEST !== '1') {
  console.error('Use a disposable local Postgres, or set COVE_MIGRATION_TEST=1 for a disposable test database.');
  process.exit(1);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const candidates = [
  path.join(root, 'rust', 'target', 'debug', 'cove-server'),
  `${path.join(root, 'rust', 'target', 'debug', 'cove-server')}.exe`,
];
const rustBinary = candidates.find((candidate) => fs.existsSync(candidate));
if (!rustBinary) {
  console.error('The Rust server binary is missing. Run cargo test in rust/ first.');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Remove local or host config values so each scenario sets the same values on
// both servers.
const baseEnv = { ...process.env };
for (const key of [
  'SITE_ORIGIN',
  'SUPPORT_EMAIL',
  'OPERATOR_NAME',
  'TURNSTILE_SECRET_KEY',
  'TURNSTILE_SITE_KEY',
  'BREVO_API_KEY',
  'MAIL_FROM',
  'COVE_EMAIL_DEBUG',
]) {
  delete baseEnv[key];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function startServer(name, command, args, port, extraEnv) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...baseEnv, HOST: '127.0.0.1', COVE_PORT: String(port), DATABASE_URL: source, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  let spawnError = null;
  const add = (chunk) => {
    log = `${log}${chunk}`.slice(-8000);
  };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  child.on('error', (error) => {
    spawnError = error;
    add(`spawn error: ${error.message}\n`);
  });
  return { name, child, port, logs: () => log, spawnError: () => spawnError };
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return;
  server.child.kill();
  for (let attempt = 0; attempt < 30 && server.child.exitCode === null; attempt += 1) {
    await sleep(100);
  }
  if (server.child.exitCode === null) server.child.kill('SIGKILL');
}

function requestJson(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: pathname, headers, timeout: 10_000, agent: false },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode, body: JSON.parse(text) });
          } catch (error) {
            reject(new Error(`${pathname} did not return JSON (${response.statusCode}): ${text.slice(0, 200)}: ${error.message}`));
          }
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error(`${pathname} timed out`)));
    request.on('error', reject);
    request.end();
  });
}

async function waitReady(server) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.spawnError()) {
      throw new Error(`${server.name} could not start: ${server.spawnError().message}`);
    }
    if (server.child.exitCode !== null) {
      throw new Error(`${server.name} exited early (${server.child.exitCode}):\n${server.logs()}`);
    }
    try {
      const response = await requestJson(server.port, '/api/health');
      if (response.status === 200) return;
    } catch {
      /* the server is still starting */
    }
    await sleep(200);
  }
  throw new Error(`${server.name} did not answer in time:\n${server.logs()}`);
}

async function compare(label, nodePort, rustPort, pathname, headers) {
  const [nodeAnswer, rustAnswer] = await Promise.all([
    requestJson(nodePort, pathname, headers),
    requestJson(rustPort, pathname, headers),
  ]);
  assert.equal(
    rustAnswer.status,
    nodeAnswer.status,
    `${label}: Rust status ${rustAnswer.status} does not match Node ${nodeAnswer.status}`,
  );
  assert.deepEqual(rustAnswer.body, nodeAnswer.body, `${label}: Rust JSON differs from Node`);
  console.log(`ok  ${label}: Node and Rust match (status ${nodeAnswer.status})`);
}

const stamp = `${Date.now().toString(36)}_${process.pid}`;
const userId = `rust-contract-${stamp}`;
const username = `rust_contract_${stamp}`;
const token = `rust-contract-token-${stamp}`;
const scenarios = [
  { label: 'default config', env: {} },
  {
    label: 'custom config',
    env: {
      SITE_ORIGIN: 'https://Chat.Example:8443/',
      OPERATOR_NAME: '  Example Team  ',
      TURNSTILE_SECRET_KEY: 'secret',
      TURNSTILE_SITE_KEY: 'site-key',
      BREVO_API_KEY: 'brevo-key',
    },
  },
  {
    label: 'scheme-less origin',
    env: { SITE_ORIGIN: 'chat.example.test', COVE_EMAIL_DEBUG: '1' },
  },
];
let client = null;
let activeServers = [];
let failed = false;

try {
  client = new pg.Client({ connectionString: source, ssl: local ? false : { rejectUnauthorized: true } });
  await client.connect();
  await client.query(
    `INSERT INTO users
       (id, username, display_name, password_hash, avatar_color, tag, status, created_at,
        accent, bio, custom_status_text, custom_status_emoji, totp_enabled, avatar_media_id,
        banner_media_id, background_media_id, email, email_verified, pending_email, plan,
        plan_renews_at, stripe_customer_id, stripe_subscription_id, onboarding_dismissed_at)
     VALUES
       ($1, $2, 'Contract Ada', 'x', '#112233', '9876', 'idle', $3, '#ff00aa',
        'Compare Node and Rust', 'Heads down', '🎧', TRUE, 'avatar-1', NULL, 'bg-2',
        $4, TRUE, NULL, 'pro', $5, 'cus_rust', 'sub_rust', $5)`,
    [userId, username, Date.now(), `${username}@example.test`, 1_700_000_000_000],
  );
  await client.query(
    `INSERT INTO sessions (token, user_id, created_at, device, last_seen_at)
     VALUES ($1, $2, $3, 'contract', 0)`,
    [token, userId, Date.now()],
  );

  const headers = {
    cookie: `cove_session=${token}`,
    'user-agent': 'Mozilla/5.0 CoveDesktop/1.0.10 Windows',
  };
  for (const scenario of scenarios) {
    const nodePort = await freePort();
    const rustPort = await freePort();
    const nodeServer = startServer('Node', process.execPath, ['server/index.mjs'], nodePort, scenario.env);
    const rustServer = startServer('Rust', rustBinary, [], rustPort, scenario.env);
    activeServers = [nodeServer, rustServer];
    try {
      await Promise.all([waitReady(nodeServer), waitReady(rustServer)]);
      await compare(`config (${scenario.label})`, nodePort, rustPort, '/api/config', headers);
      if (scenario.label === 'default config') {
        await compare('account', nodePort, rustPort, '/api/me', headers);
        await compare('signed out', nodePort, rustPort, '/api/me', {});
      }
    } finally {
      await Promise.all([stopServer(nodeServer), stopServer(rustServer)]);
      activeServers = [];
    }
  }
  console.log('Rust account contract matches Node.');
} catch (error) {
  failed = true;
  console.error(`Rust account contract check failed: ${error.message}`);
  for (const server of activeServers) {
    if (server.logs()) console.error(`--- ${server.name} log ---\n${server.logs()}`);
  }
} finally {
  await Promise.all(activeServers.map(stopServer));
  if (client) {
    await client.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
process.exit(failed ? 1 : 0);
