// Fake flyctl for local staging tests: machine list/start, SSH helpers and proxy.
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_SECRET, PRODUCTION_APP, STAGING_APP } from './staging-voice-constants.mjs';

const FIXTURE_ENV = 'COVE_STAGING_FIXTURE';

export function fixtureFlyEnv(ports, remotePort, extra = {}) {
  return { [FIXTURE_ENV]: JSON.stringify({ ports, remotePort, ...extra }) };
}

async function runFakeFly() {
  const args = process.argv.slice(2);
  const fixture = JSON.parse(process.env[FIXTURE_ENV] ?? '{}');
  if (args[0] === 'machines' && args[1] === 'list') {
    process.stdout.write(JSON.stringify(fixture.machines ?? [
      { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'bbbbbbbbbb', state: 'started', image_ref: { repository: STAGING_APP } },
      { id: 'cccccccccc', state: 'started', image_ref: { repository: 'other-app' } },
      { id: 'dddddddddd', state: 'stopped', image_ref: { repository: STAGING_APP } },
    ]));
    process.exit(0);
  }
  if (args[0] === 'machine' && args[1] === 'start') {
    if (fixture.failStart) process.exit(1);
    process.exit(0);
  }
  if (args[0] === 'ssh' && args[1] === 'console') {
    const command = String(args[args.indexOf('-C') + 1] ?? '');
    const app = String(args[args.indexOf('-a') + 1] ?? '');
    if (command.includes('printenv COVE_BUS_SECRET')) {
      if (fixture.failSsh) process.exit(1);
      process.stdout.write(`${fixture.busSecret ?? FIXTURE_SECRET}\n`);
      process.exit(0);
    }
    if (command.includes('cove-staging-clean.mjs')) {
      if (fixture.failCleanSsh) process.exit(1);
      process.stdout.write(`${JSON.stringify(fixture.cleanResult ?? { before: { users: 0, guilds: 0 }, deleted: { users: 0, guilds: 0 }, after: { users: 0, guilds: 0 } })}\n`);
      process.exit(0);
    }
    if (command.includes('cove-staging-count.mjs')) {
      if (fixture.failCountSsh) process.exit(1);
      process.stdout.write(`${JSON.stringify(fixture.countResult ?? { users: 0, guilds: 0 })}\n`);
      process.exit(0);
    }
    if (command.includes('cove-staging-db-id.mjs')) {
      const stagingHash = fixture.stagingDbHash ?? 'a'.repeat(64);
      const productionHash = fixture.prodDbHash ?? 'b'.repeat(64);
      if (app === PRODUCTION_APP) {
        if (fixture.failProdDbId) process.exit(1);
        if (fixture.requireProdToken && process.env.FLY_API_TOKEN !== fixture.requireProdToken) process.exit(1);
        process.stdout.write(`${fixture.sameDb ? stagingHash : productionHash}\n`);
        process.exit(0);
      }
      if (fixture.failStagingDbId) process.exit(1);
      process.stdout.write(`${stagingHash}\n`);
      process.exit(0);
    }
    process.exit(2);
  }
  if (args[0] !== 'proxy') process.exit(2);
  const [local, remote] = String(args[1] ?? '').split(':').map(Number);
  const id = /^([a-f0-9]{10,20})\.vm\./.exec(String(args[2] ?? ''))?.[1];
  if (args[3] !== '-a' || args[4] !== STAGING_APP || remote !== fixture.remotePort || !fixture.ports?.[id]) {
    process.exit(2);
  }
  const upstream = Number(fixture.ports[id]);
  const server = net.createServer((client) => {
    const target = net.connect(upstream, '127.0.0.1');
    client.pipe(target);
    target.pipe(client);
    client.on('error', () => target.destroy());
    target.on('error', () => client.destroy());
    client.on('close', () => target.destroy());
    target.on('close', () => client.destroy());
  });
  server.on('error', () => process.exit(3));
  server.listen(local, '127.0.0.1');
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 100).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runFakeFly();
}
