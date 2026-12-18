// Guard that COVE_PEERS matches the Fly machines before a deploy.
//
// A replaced or renamed machine leaves a stale address in COVE_PEERS. The
// status page and peer alert catch it after deploy; this guard catches it
// before deploy by reading the machine list and the running COVE_PEERS value.
//
//   node scripts/checks/peer-guard.mjs --app covevoice
//   npm run guard:peers -- --app cove-staging-voice
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MACHINE_ID = /^[a-f0-9]{10,20}$/i;
const PEER_HOST = /^([a-f0-9]{10,20})\.vm\.([a-z0-9-]+)\.internal$/i;

/** Plain sentences for a stale, missing, duplicate or wrong peer list. */
export function peerConfigProblems(machines, peerEnv, { app = '', port = 8787 } = {}) {
  const problems = [];
  const appName = String(app ?? '').trim().toLowerCase();
  const portNumber = Number(port);
  if (!appName) problems.push('The Fly app name is missing.');
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    problems.push(`The app port ${port} is not valid.`);
  }
  const list = Array.isArray(machines) ? machines : [];
  if (list.length === 0) {
    problems.push(`No Fly machines were found for ${appName || 'this app'}.`);
  }
  const machineIds = [];
  for (const machine of list) {
    const raw = String(machine?.id ?? '').trim().toLowerCase();
    if (!MACHINE_ID.test(raw)) {
      problems.push(`A Fly machine has an invalid id: ${machine?.id ?? 'missing'}.`);
      continue;
    }
    if (machineIds.includes(raw)) {
      problems.push(`Machine ${raw} appears more than once in the Fly machine list.`);
      continue;
    }
    machineIds.push(raw);
  }

  const rawEnv = String(peerEnv ?? '').trim();
  const entries = rawEnv
    ? rawEnv
        .split(',')
        .map((entry) => entry.trim())
    : [];
  const expected = machineIds.map(
    (id) => `http://${id}.vm.${appName}.internal:${portNumber}`,
  );
  const configuredIds = new Map();
  if (entries.length === 0) {
    if (machineIds.length > 1) {
      problems.push(
        `COVE_PEERS is not set for ${appName || 'this app'}; ${machineIds.length} machines need peer addresses.`,
      );
    }
    return { problems, expected, peers: [] };
  }

  const seenUrls = new Set();
  const peers = [];
  entries.forEach((entry, index) => {
    if (!entry) {
      problems.push(`Peer entry ${index + 1} is empty.`);
      return;
    }
    let url;
    try {
      url = new URL(entry);
    } catch {
      problems.push(`Peer entry ${index + 1} is not a valid URL: ${entry}.`);
      return;
    }
    if (url.protocol !== 'http:') {
      problems.push(`Peer ${entry} must use http.`);
      return;
    }
    if (
      url.username ||
      url.password ||
      (url.pathname && url.pathname !== '/') ||
      url.search ||
      url.hash
    ) {
      problems.push(`Peer ${entry} must be a plain private address.`);
      return;
    }
    const match = PEER_HOST.exec(url.hostname);
    if (!match) {
      problems.push(`Peer ${entry} is not a Fly machine private address.`);
      return;
    }
    const id = match[1].toLowerCase();
    const hostApp = match[2].toLowerCase();
    const listedPort = Number(url.port);
    if (hostApp !== appName) {
      problems.push(`Peer ${entry} points at ${hostApp}, not ${appName}.`);
      return;
    }
    if (!Number.isInteger(listedPort) || listedPort < 1 || listedPort > 65535) {
      problems.push(`Peer ${entry} has an invalid port.`);
      return;
    }
    if (Number.isInteger(portNumber) && listedPort !== portNumber) {
      problems.push(`Peer ${entry} uses port ${listedPort}, but ${appName} uses ${portNumber}.`);
      return;
    }
    const normalized = `http://${id}.vm.${hostApp}.internal:${listedPort}`;
    if (seenUrls.has(normalized)) {
      problems.push(`Peer ${entry} is listed more than once.`);
      return;
    }
    if (configuredIds.has(id)) {
      problems.push(`Machine ${id} appears more than once in COVE_PEERS.`);
      return;
    }
    seenUrls.add(normalized);
    configuredIds.set(id, normalized);
    peers.push({ id, url: normalized });
  });

  for (const peer of peers) {
    if (!machineIds.includes(peer.id)) {
      problems.push(`Peer ${peer.url} is stale: machine ${peer.id} is not in ${appName}.`);
    }
  }
  for (const id of machineIds) {
    if (!configuredIds.has(id)) {
      problems.push(`Machine ${id} is missing from COVE_PEERS.`);
    }
  }
  return { problems, expected, peers };
}

export function parseGuardArgs(argv = [], env = process.env) {
  let app = String(env.PEER_GUARD_APP ?? '').trim();
  let port = Number(env.PEER_GUARD_PORT || 8787);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      return { help: true, app, port };
    }
    if (arg === '--app' || arg === '--port') {
      const value = argv[index + 1];
      if (value === undefined) return { error: `Missing value for ${arg}.` };
      index += 1;
      if (arg === '--app') app = value;
      else port = Number(value);
    } else if (arg.startsWith('--app=')) {
      app = arg.slice('--app='.length);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else {
      return { error: `Unknown argument: ${arg}.` };
    }
  }
  app = app.trim();
  if (!app) return { error: 'Set --app <fly-app> or PEER_GUARD_APP.' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: `The app port ${port} is not valid.` };
  }
  return { app, port };
}

function defaultFlyRun(fly, args, env) {
  return spawnSync(fly, args, { encoding: 'utf8', env });
}

/** Read the Fly machines and the running COVE_PEERS value, then compare them. */
export function runPeerGuard({
  app,
  port = 8787,
  fly = process.env.FLYCTL_PATH || 'flyctl',
  flyPrefix = [],
  env = process.env,
  run = defaultFlyRun,
  log = console.log,
} = {}) {
  let machines;
  try {
    const listed = run(fly, [...flyPrefix, 'machines', 'list', '-a', app, '--json'], env);
    if (listed.error || listed.status !== 0) {
      throw new Error(`Cannot list Fly machines for ${app}. Check Fly access.`);
    }
    machines = JSON.parse(listed.stdout);
  } catch (error) {
    const message =
      error instanceof SyntaxError
        ? `Cannot read the machine list for ${app}.`
        : error.message;
    log(`FAIL ${message}`);
    return { ok: false, problems: [message], machines: [], peers: [], expected: [] };
  }

  const started = (Array.isArray(machines) ? machines : [])
    .filter((machine) => machine?.state === 'started')
    .map((machine) => String(machine.id ?? '').trim().toLowerCase())
    .filter((id) => MACHINE_ID.test(id));
  if (started.length === 0) {
    const message = `No started machine is available for ${app} to read COVE_PEERS.`;
    log(`FAIL ${message}`);
    return { ok: false, problems: [message], machines, peers: [], expected: [] };
  }

  let peerEnv = null;
  for (const id of started) {
    const result = run(
      fly,
      [...flyPrefix, 'machine', 'exec', id, 'printenv COVE_PEERS', '-a', app, '--json'],
      env,
    );
    if (result.error || result.status !== 0) continue;
    let data;
    try {
      data = JSON.parse(result.stdout);
    } catch {
      continue;
    }
    const stdout = String(data.stdout ?? '');
    const code = Number(data.exit_code ?? 0);
    const stderr = String(data.stderr ?? '').trim();
    if (code === 0) {
      peerEnv = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
      break;
    }
    // `printenv` exits 1 with no output when the variable is not set.
    if (stdout.trim() === '' && stderr === '') {
      peerEnv = '';
      break;
    }
  }
  if (peerEnv === null) {
    const message = `Cannot read COVE_PEERS from a started ${app} machine.`;
    log(`FAIL ${message}`);
    return { ok: false, problems: [message], machines, peers: [], expected: [] };
  }

  const checked = peerConfigProblems(machines, peerEnv, { app, port });
  if (checked.problems.length === 0) {
    const count = checked.expected.length;
    const peerWord = count === 1 ? 'machine' : 'machines';
    log(`ok  COVE_PEERS matches ${count} ${peerWord} for ${app} (${count}/${count})`);
    return { ok: true, ...checked, machines };
  }
  for (const problem of checked.problems) log(`FAIL ${problem}`);
  log(`peer guard failed for ${app}: ${checked.problems.join('; ')}`);
  return { ok: false, ...checked, machines };
}

const direct =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (direct) {
  const parsed = parseGuardArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      'Usage: node scripts/checks/peer-guard.mjs --app <fly-app> [--port 8787]\nCheck that COVE_PEERS matches the Fly machines before a deploy.',
    );
  } else if (parsed.error) {
    console.log(`peer guard failed: ${parsed.error}`);
    process.exitCode = 1;
  } else {
    const result = runPeerGuard(parsed);
    if (!result.ok) process.exitCode = 1;
  }
}
