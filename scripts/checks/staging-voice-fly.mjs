// Fly CLI helpers: machine selection, tunnels, remote commands and the bus secret.
import { spawn, spawnSync } from 'node:child_process';
import { freePort } from './free-port.mjs';
import { STAGING_APP, STAGING_REMOTE_PORT } from './staging-voice-constants.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function flyRun({ fly = 'flyctl', flyPrefix = [], env = process.env } = {}, args) {
  return spawnSync(fly, [...flyPrefix, ...args], { encoding: 'utf8', env });
}

export function selectMachineIds(machines, app = STAGING_APP) {
  const started = Array.isArray(machines)
    ? machines.filter((machine) => machine?.state === 'started')
    : [];
  return [...new Set(started
    .filter((machine) => machine.image_ref?.repository === app)
    .map((machine) => machine.id)
    .filter((id) => /^[a-f0-9]{10,20}$/.test(id)))];
}

export function proxyArguments({ localPort, remotePort = STAGING_REMOTE_PORT, id, app = STAGING_APP }) {
  return ['proxy', `${localPort}:${remotePort}`, `${id}.vm.${app}.internal`, '-a', app];
}

export function listMachines(options, app = STAGING_APP) {
  const list = flyRun(options, ['machines', 'list', '-a', app, '--json']);
  if (list.status !== 0) {
    throw new Error(`Cannot list Fly machines for ${app}. Check Fly access.`);
  }
  try {
    return JSON.parse(list.stdout);
  } catch {
    throw new Error('Cannot read the staging machine list.');
  }
}

export async function ensureMachines(options, app = STAGING_APP) {
  const machines = listMachines(options, app);
  if (!Array.isArray(machines) || machines.length < 2) {
    throw new Error('Staging needs at least two machines.');
  }
  for (const machine of machines.filter((entry) => entry.state !== 'started')) {
    const started = flyRun(options, ['machine', 'start', machine.id, '-a', app]);
    if (started.status !== 0) throw new Error(`Could not start staging machine ${machine.id}.`);
  }
  for (let i = 0; i < 60; i += 1) {
    const poll = flyRun(options, ['machines', 'list', '-a', app, '--json']);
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

function machineExec(options, app, command) {
  const id = selectMachineIds(listMachines(options, app), app)[0];
  if (!id) throw new Error(`No started machine is available for ${app}.`);
  const result = flyRun(options, ['machine', 'exec', id, command, '-a', app, '--json']);
  if (result.status !== 0) return { status: result.status || 1, stdout: '', stderr: result.stderr ?? '' };
  try {
    const data = JSON.parse(result.stdout);
    return {
      status: Number(data.exit_code ?? 0),
      stdout: String(data.stdout ?? ''),
      stderr: String(data.stderr ?? ''),
    };
  } catch {
    return { status: 1, stdout: '', stderr: result.stderr ?? '' };
  }
}

export function readBusSecret(options, app = STAGING_APP) {
  const result = machineExec(options, app, 'printenv COVE_BUS_SECRET');
  if (result.status !== 0) throw new Error('Cannot read the staging bus secret over Fly.');
  const secret = result.stdout.trim().split(/\r?\n/).pop().trim();
  if (secret.length < 16) throw new Error('The staging bus secret is missing or too short.');
  return secret;
}

export function execNode(options, app, script, filename) {
  const encoded = Buffer.from(script).toString('base64');
  const command = `sh -c 'echo ${encoded} | base64 -d > /tmp/${filename} && cd /app && node /tmp/${filename}; code=$?; rm -f /tmp/${filename}; exit $code'`;
  return machineExec(options, app, command);
}

export async function startTunnel(options, { app = STAGING_APP, remotePort = STAGING_REMOTE_PORT, id } = {}) {
  const port = await freePort();
  const child = spawn(options.fly ?? 'flyctl', [
    ...(options.flyPrefix ?? []),
    ...proxyArguments({ localPort: port, remotePort, id, app }),
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: options.env ?? process.env,
  });
  child.stderr.resume();
  child.on('error', () => {});
  return { child, base: `http://127.0.0.1:${port}` };
}
