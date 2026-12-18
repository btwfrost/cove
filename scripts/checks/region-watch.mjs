// Checks that every place the deployment covers is answering.
//
// A region can drop alone while the home page and one machine still answer.
// This check asks /api/status, retries a lost region twice (a status answer is
// cached for five seconds), and exits non-zero if a region is still missing.
// The Region alert workflow runs it every ten minutes and opens a GitHub issue,
// so the repository owner gets an email. Run it by hand with:
//
//   npm run check:regions
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWatchEnv, watchStatus } from './status-watch.mjs';

/** Plain sentences for every place that is not up. Empty means all is well. */
export function regionProblems(status) {
  const servers = status?.servers;
  if (!Array.isArray(servers) || servers.length === 0) {
    return ['The status answer has no region list.'];
  }
  const problems = [];
  for (const server of servers) {
    if (server?.state === 'up') continue;
    const code = String(server?.code ?? '').trim();
    const name = String(server?.name ?? '').trim();
    const label = name && code ? `${name} (${code})` : name || code || 'One region';
    const reason = server?.state === 'unknown' ? 'not answering' : String(server?.state || 'unknown');
    problems.push(`${label} is ${reason}`);
  }
  if (
    problems.length === 0 &&
    Number.isFinite(status.checkedServers) &&
    Number.isFinite(status.totalServers) &&
    status.checkedServers < status.totalServers
  ) {
    problems.push(`Only ${status.checkedServers} of ${status.totalServers} regions answered.`);
  }
  return problems;
}

/**
 * Ask the status endpoint up to `attempts` times. Returns
 * { ok, body, problems }. Never throws.
 */
export async function checkRegions(options = {}) {
  const env = readWatchEnv('REGION');
  return watchStatus({
    base: options.base ?? env.base,
    attempts: options.attempts ?? env.attempts,
    delayMs: options.delayMs ?? env.delayMs,
    timeoutMs: options.timeoutMs ?? 12_000,
    fetchImpl: options.fetchImpl ?? fetch,
    log: options.log ?? console.log,
    userAgent: 'Cove-region-watch/1',
    problems: regionProblems,
    pass: (body) => {
      const up = body.servers.filter((server) => server?.state === 'up').length;
      const total = Number.isFinite(body.totalServers) ? body.totalServers : body.servers.length;
      return `ok  every region answered (${up}/${total})`;
    },
  });
}

const direct =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (direct) {
  const result = await checkRegions();
  if (!result.ok) {
    console.log(`region check failed: ${result.problems.join('; ')}`);
    process.exitCode = 1;
  }
}
