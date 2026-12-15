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

const DEFAULT_BASE = String(
  process.env.REGION_CHECK_BASE || process.env.SITE_URL || 'https://covevoice.com',
).replace(/\/+$/, '');
const DEFAULT_ATTEMPTS = Math.max(1, Number(process.env.REGION_CHECK_ATTEMPTS) || 3);
const DEFAULT_DELAY_MS = (() => {
  const given = process.env.REGION_CHECK_DELAY_MS;
  if (given === undefined || given === '') return 5000;
  const value = Number(given);
  return Number.isFinite(value) && value >= 0 ? value : 5000;
})();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
export async function checkRegions({
  base = DEFAULT_BASE,
  attempts = DEFAULT_ATTEMPTS,
  delayMs = DEFAULT_DELAY_MS,
  timeoutMs = 12_000,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const tries = Math.max(1, Number(attempts) || 1);
  let lastBody = null;
  let problems = ['The region check did not run.'];
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const response = await fetchImpl(`${base}/api/status`, {
        headers: { 'user-agent': 'Cove-region-watch/1' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body = await response.json();
      lastBody = body;
      problems = regionProblems(body);
      if (problems.length === 0) {
        const up = body.servers.filter((server) => server?.state === 'up').length;
        const total = Number.isFinite(body.totalServers) ? body.totalServers : body.servers.length;
        log(`ok  every region answered (${up}/${total})`);
        return { ok: true, body, problems: [] };
      }
      log(`lost ${problems.join('; ')} (attempt ${attempt}/${tries})`);
    } catch (error) {
      lastBody = null;
      problems = [`The status endpoint did not answer: ${error.message}`];
      log(`${problems[0]} (attempt ${attempt}/${tries})`);
    }
    if (attempt < tries) await wait(delayMs);
  }
  return { ok: false, body: lastBody, problems };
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
