// Local fake Fly CLI for the staging-voice end-to-end fixture.
import net from 'node:net';

const APP = 'cove-staging-voice';
const args = process.argv.slice(2);

if (args[0] === 'machines' && args[1] === 'list') {
  process.stdout.write(JSON.stringify([
    { id: 'aaaaaaaaaa', state: 'started', image_ref: { repository: APP } },
    { id: 'bbbbbbbbbb', state: 'started', image_ref: { repository: APP } },
    { id: 'cccccccccc', state: 'started', image_ref: { repository: 'other-app' } },
    { id: 'dddddddddd', state: 'stopped', image_ref: { repository: APP } },
  ]));
  process.exit(0);
}

if (args[0] === 'proxy') {
  const [local, remote] = String(args[1] ?? '').split(':').map(Number);
  const host = String(args[2] ?? '');
  const app = args[3] === '-a' ? args[4] : null;
  const expectedRemote = Number(process.env.STAGING_TEST_EXPECT_REMOTE ?? '8787');
  if (app !== APP || remote !== expectedRemote) {
    console.error(`unexpected proxy target: ${args.join(' ')}`);
    process.exit(2);
  }
  const match = /^([a-f0-9]{10,20})\.vm\.cove-staging-voice\.internal$/.exec(host);
  if (!match) {
    console.error(`unexpected proxy host: ${host}`);
    process.exit(2);
  }
  const ports = JSON.parse(process.env.STAGING_TEST_PORTS ?? '{}');
  const upstream = Number(ports[match[1]]);
  if (!upstream) {
    console.error(`no local fixture for machine ${match[1]}`);
    process.exit(2);
  }
  const server = net.createServer((client) => {
    const target = net.connect(upstream, '127.0.0.1');
    client.pipe(target);
    target.pipe(client);
    client.on('error', () => target.destroy());
    target.on('error', () => client.destroy());
    client.on('close', () => target.destroy());
    target.on('close', () => client.destroy());
  });
  server.on('error', (error) => {
    console.error(error.message);
    process.exit(3);
  });
  server.listen(local, '127.0.0.1');
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 100).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  console.error(`unexpected flyctl arguments: ${args.join(' ')}`);
  process.exit(2);
}
