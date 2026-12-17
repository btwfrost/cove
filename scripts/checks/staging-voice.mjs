// Run the staging voice check against real Fly staging machines. The Fly app
// and public host are fixed here; only credentials and the remote port vary.
import { parseRemotePort, readStagingCredentials } from './staging-voice-credentials.mjs';
import { runStagingVoice } from './staging-voice-core.mjs';
import { STAGING_APP, STAGING_PUBLIC, STAGING_SECRET_NAMES } from './staging-voice-constants.mjs';
import { redact } from './staging-voice-shared.mjs';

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

const redactValues = [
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
  console.error(`staging voice check failed: ${redact(error?.message ?? 'error', redactValues)}`);
  process.exitCode = 1;
}
