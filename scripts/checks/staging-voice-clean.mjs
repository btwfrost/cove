// Remove stale staging test data without creating new accounts or servers.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STAGING_PUBLIC } from './staging-voice-constants.mjs';
import { ensureMachines } from './staging-voice-fly.mjs';
import { assertSeparateDatabase, cleanStaleData, countStaleData } from './staging-voice-db.mjs';
import { assertStagingConfig, redact } from './staging-voice-shared.mjs';

const CONFIRM = 'cove-staging-voice';

export async function runStagingClean({
  base = STAGING_PUBLIC,
  fly = process.env.FLYCTL_PATH || 'flyctl',
  flyPrefix = [],
  env = process.env,
  log = (line) => console.log(line),
  error = (line) => console.error(line),
} = {}) {
  const flyOptions = { fly, flyPrefix, env };
  try {
    await assertStagingConfig(base);
    await ensureMachines(flyOptions);
    assertSeparateDatabase(flyOptions);
    const cleaned = cleanStaleData(flyOptions);
    const remaining = countStaleData(flyOptions);
    if ((remaining.users ?? 0) > 0 || (remaining.guilds ?? 0) > 0) {
      throw new Error(`Staging database still has ${remaining.users} test users and ${remaining.guilds} test servers.`);
    }
    log(`ok   removed ${cleaned.deleted?.users ?? 0} test users and ${cleaned.deleted?.guilds ?? 0} test servers`);
    log('ok   staging test data is clean');
    return 0;
  } catch (err) {
    error(`staging clean failed: ${redact(err instanceof Error ? err.message : String(err))}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.STAGING_CLEAN_CONFIRM !== CONFIRM) {
    console.error('Set STAGING_CLEAN_CONFIRM=cove-staging-voice to remove stale staging test data.');
    process.exit(1);
  }
  process.exit(await runStagingClean());
}
