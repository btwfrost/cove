// Fake flyctl for local staging tests: machine list/start, machine exec and proxy.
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
    const app = String(args[args.indexOf('-a') + 1] ?? '');
    const defaults = app === PRODUCTION_APP
      ? [{ id: 'eeeeeeeeee', state: 'started', image_ref: { repository: PRODUCTION_APP } }]
      : [
        { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: STAGING_APP } },
        { id: 'bbbbbbbbbb', state: 'started', image_ref: { repository: STAGING_APP } },
        { id: 'cccccccccc', state: 'started', image_ref: { repository: 'other-app' } },
        { id: 'dddddddddd', state: 'stopped', image_ref: { repository: STAGING_APP } },
      ];
    process.stdout.write(JSON.stringify(fixture.machines ?? defaults));
    process.exit(0);
  }
  if (args[0] === 'machine' && args[1] === 'start') {
    if (fixture.failStart) process.exit(1);
    process.exit(0);
  }
  if (args[0] === 'machine' && args[1] === 'exec') {
    const command = String(args[3] ?? '');
    const app = String(args[args.indexOf('-a') + 1] ?? '');
    const reply = (exitCode, stdout = '') => {
      process.stdout.write(JSON.stringify({ exit_code: exitCode, stdout, stderr: '' }));
      process.exit(0);
    };
    if (command.includes('printenv COVE_BUS_SECRET')) {
      if (fixture.failSsh) return reply(1);
      return reply(0, `${fixture.busSecret ?? FIXTURE_SECRET}\n`);
    }
    if (command.includes('cove-staging-clean.mjs')) {
      if (fixture.failCleanSsh) return reply(1);
      return reply(0, `${JSON.stringify(fixture.cleanResult ?? { before: { users: 0, guilds: 0 }, deleted: { users: 0, guilds: 0 }, after: { users: 0, guilds: 0 } })}\n`);
    }
    if (command.includes('cove-staging-count.mjs')) {
      if (fixture.failCountSsh) return reply(1);
      return reply(0, `${JSON.stringify(fixture.countResult ?? { users: 0, guilds: 0 })}\n`);
    }
    if (command.includes('cove-staging-db-id.mjs')) {
      const stagingHash = fixture.stagingDbHash ?? 'a'.repeat(64);
      const productionHash = fixture.prodDbHash ?? 'b'.repeat(64);
      if (app === PRODUCTION_APP) {
        if (fixture.failProdDbId) return reply(1);
        if (fixture.requireProdToken && process.env.FLY_API_TOKEN !== fixture.requireProdToken) return reply(1);
        return reply(0, `${fixture.sameDb ? stagingHash : productionHash}\n`);
      }
      if (fixture.failStagingDbId) return reply(1);
      return reply(0, `${stagingHash}\n`);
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
