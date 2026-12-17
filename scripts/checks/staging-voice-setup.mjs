// Create temporary staging test data, run the live staging voice check, and
// remove the data again. Guarded by an explicit confirmation value.
import { parseRemotePort } from './staging-voice-credentials.mjs';
import { runStagingVoice } from './staging-voice-core.mjs';
import { STAGING_APP, STAGING_PUBLIC } from './staging-voice-constants.mjs';
import { ensureMachines, readBusSecret } from './staging-voice-fly.mjs';
import { assertSeparateDatabase, cleanStaleData } from './staging-voice-db.mjs';
import { createStagingProvisioner } from './staging-voice-provision.mjs';
import { assertStagingConfig, isMain, redact, requireConfirm } from './staging-voice-shared.mjs';

const CONFIRM = 'cove-staging-voice';

export async function runStagingSetup({
  base = STAGING_PUBLIC,
  fly = process.env.FLYCTL_PATH || 'flyctl',
  flyPrefix = [],
  env = process.env,
  remotePort = parseRemotePort(env.STAGING_APP_PORT),
  log = (line) => console.log(line),
  error = (line) => console.error(line),
} = {}) {
  const flyOptions = { fly, flyPrefix, env };
  const provisioner = createStagingProvisioner({ base, log });
  let secret = '';
  let exitCode = 0;
  const secretValues = () => [
    secret,
    provisioner.password,
    ...provisioner.accounts.flatMap((account) => [account.cookie, account.cookie.replace(/^cove_session=/, '')]),
  ];

  try {
    await assertStagingConfig(base);
    await ensureMachines(flyOptions);
    assertSeparateDatabase(flyOptions);
    secret = readBusSecret(flyOptions);
    const stale = cleanStaleData(flyOptions);
    if ((stale.deleted?.users ?? 0) > 0 || (stale.deleted?.guilds ?? 0) > 0) {
      log('ok   stale staging test data removed');
    }
    const { accounts, channelId } = await provisioner.provision();
    await runStagingVoice({
      app: STAGING_APP,
      publicBase: base,
      remotePort,
      fly,
      flyPrefix,
      env,
      credentials: { secret, channel: channelId, cookies: accounts.map((account) => account.cookie) },
      log,
    });
  } catch (err) {
    error(`staging setup failed: ${redact(err instanceof Error ? err.message : String(err), secretValues())}`);
    exitCode = 1;
  } finally {
    const problems = await provisioner.cleanup(flyOptions);
    if (problems.length) {
      error(`staging cleanup failed: ${redact(problems.join('; '), secretValues())}`);
      exitCode = 1;
    } else if (provisioner.createdCount > 0) {
      log('ok   staging test data removed');
    }
  }
  return exitCode;
}

if (isMain(import.meta.url)) {
  requireConfirm(
    'STAGING_SETUP_CONFIRM',
    CONFIRM,
    'Set STAGING_SETUP_CONFIRM=cove-staging-voice to create and remove temporary staging test data.',
  );
  let remotePort;
  try {
    remotePort = parseRemotePort(process.env.STAGING_APP_PORT);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  process.exit(await runStagingSetup({ remotePort }));
}
