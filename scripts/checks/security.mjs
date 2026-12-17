/**
 * Security checks: a small set of holes that must stay closed.
 * Run with: node scripts/checks/security.mjs
 *
 * It boots a throwaway server on a free local port with a unique throwaway
 * database, registers two accounts and asserts access control, upload safety,
 * text handling, public cache headers and sign-out behavior.
 */
import { freePort } from './free-port.mjs';
import { checkAccess } from './security-access.mjs';
import { checkContent } from './security-content.mjs';
import { checkLogout } from './security-logout.mjs';
import { checkPublicPages } from './security-public.mjs';
import { envPort, startHarness } from './security-harness.mjs';

const PORT = envPort('COVE_SECURITY_PORT') ?? (await freePort());
const run = `${Date.now().toString(36).slice(-4)}${process.pid.toString(36).slice(-3)}`;
const DB_NAME = `cove_security_${run}`;
const PASSWORD = 'security-check-123';

const testUrl = (() => {
  const url = new URL(String(process.env.DATABASE_URL ?? ''));
  url.pathname = `/${DB_NAME}`;
  return url.toString();
})();

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

let harness = null;
try {
  harness = await startHarness({
    port: PORT,
    dbName: DB_NAME,
    testUrl,
    operatorName: `operator_${run}`,
  });
  const { base, call, uploadStatusBeforeBody } = harness;
  check('server boots on a fresh database', true);
  const accounts = await checkAccess({
    call,
    check,
    run,
    password: PASSWORD,
    serverLog: harness.serverLog,
  });
  await checkContent({
    call,
    uploadStatusBeforeBody,
    check,
    base,
    cookieA: accounts.cookieA,
    cookieB: accounts.cookieB,
    guildA: accounts.guildA,
    channelA: accounts.channelA,
    bootB: accounts.bootB,
  });
  await checkPublicPages({ base, check, outsider: accounts.outsider });
  await checkLogout({ base, port: PORT, call, check, outsider: accounts.outsider });
} catch (error) {
  failures += 1;
  const detail = harness?.serverLog?.slice(-400);
  console.error('security check error: ' + (error instanceof Error ? error.message : String(error)) + (detail ? ' ' + detail : ''));
} finally {
  if (harness) await harness.stop();
}

console.log(failures === 0 ? 'all security checks passed' : failures + ' security check(s) failed');
process.exit(failures === 0 ? 0 : 1);
