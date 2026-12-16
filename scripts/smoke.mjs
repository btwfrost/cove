/**
 * End-to-end smoke test for the Cove API and realtime layer.
 * Run with: npm run smoke
 * It starts a throwaway server on port 8899 with a temporary database.
 * The check groups live in ./smoke; this file starts the server and runs them in order.
 */
import {
  PORT,
  base,
  testUrl,
  resetTestDatabase,
  startStubServer,
  startServer,
} from './smoke/setup.mjs';
import {
  createCheck,
  waitForHealth,
  makeClientClass,
  waitForEvent,
  createUpload,
} from './smoke/harness.mjs';
import { runChat } from './smoke/chat.mjs';
import { runVoiceAndSecurity } from './smoke/voice-security.mjs';
import { runSocial } from './smoke/social.mjs';
import { runReportsAndRoles } from './smoke/reports-roles.mjs';
import { runModeration } from './smoke/moderation.mjs';
import { runAssetsAndSettings } from './smoke/assets-settings.mjs';
import { runRolesAndAccess } from './smoke/roles-access.mjs';
import { runCallsAndAccount } from './smoke/calls-account.mjs';

await resetTestDatabase();
const stub = await startStubServer();
const { server, getLog } = startServer();
const { checks, check } = createCheck();
const upload = createUpload(base);
const Client = makeClientClass(base, PORT);
const ctx = { base, testUrl, check, Client, waitForEvent, upload, server };

let exitCode = 0;
try {
  check('server starts', await waitForHealth(base), getLog());
  await runChat(ctx);
  await runVoiceAndSecurity(ctx);
  await runSocial(ctx);
  await runReportsAndRoles(ctx);
  await runModeration(ctx);
  await runAssetsAndSettings(ctx);
  await runRolesAndAccess(ctx);
  await runCallsAndAccount(ctx);
} catch (error) {
  check('test run finished without throwing', false, error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  server.kill('SIGTERM');
  stub.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  console.log('Failures:');
  for (const entry of failed) console.log(`- ${entry.name} ${entry.extra}`);
  console.log('\nServer log:\n', getLog());
  exitCode = 1;
}
process.exit(exitCode);
