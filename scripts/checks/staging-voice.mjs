// Run the staging voice check against real Fly staging machines. The Fly app
// and public host are fixed here; only credentials and the remote port vary.
import {
  parseRemotePort,
  readStagingCredentials,
  runStagingVoice,
  STAGING_APP,
  STAGING_PUBLIC,
  STAGING_SECRET_NAMES,
} from './staging-voice-core.mjs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

let remotePort;
try {
  remotePort = parseRemotePort(process.env.STAGING_APP_PORT);
} catch (error) {
  fail(error.message);
}

let credentials;
try {
  credentials = readStagingCredentials(process.env);
} catch (error) {
  fail(error.message);
}

const redact = [
  credentials.secret,
  ...credentials.cookies,
  ...STAGING_SECRET_NAMES.map((name) => process.env[name]),
];

try {
  await runStagingVoice({
    app: STAGING_APP,
    publicBase: STAGING_PUBLIC,
    remotePort,
    fly: process.env.FLYCTL_PATH || 'flyctl',
    env: process.env,
    credentials,
  });
} catch (error) {
  let message = String(error?.message ?? 'error');
  for (const value of redact) {
    if (value) message = message.split(value).join('[redacted]');
  }
  console.error(`staging voice check failed: ${message}`);
  process.exitCode = 1;
}
