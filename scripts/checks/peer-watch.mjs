// Checks that every peer configured in COVE_PEERS answers the health probe.
//
// A stale peer address (for example an old Fly machine after a replacement)
// still leaves every listed region up, so the region check cannot see it. The
// status page counts configured and answering peers; this check fails when a
// configured peer does not answer. It asks /api/status, retries a miss twice
// because the status answer is cached for five seconds, and exits non-zero
// when a peer is still missing. The Peer alert workflow runs it every ten
// minutes and opens a GitHub issue, like the region alert. Run it by hand:
//
//   npm run check:peers
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_BASE = String(
  process.env.PEER_CHECK_BASE || process.env.SITE_URL || 'https://covevoice.com',
).replace(/\/+$/, '');
const DEFAULT_ATTEMPTS = Math.max(1, Number(process.env.PEER_CHECK_ATTEMPTS) || 3);
const DEFAULT_DELAY_MS = (() => {
  const given = process.env.PEER_CHECK_DELAY_MS;
  if (given === undefined || given === '') return 5000;
  const value = Number(given);
  return Number.isFinite(value) && value >= 0 ? value : 5000;
})();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Plain sentences for a stale or missing peer. Empty means all is well. */
export function peerProblems(status) {
  const network = status?.peerNetwork;
  if (!network || typeof network !== 'object') {
    return ['The status answer has no peer network health.'];
  }
  if (!network.enabled) return [];
  const configured = Number(network.configured);
  const answered = Number(network.answered);
  if (
    !Number.isInteger(configured) ||
    !Number.isInteger(answered) ||
    configured < 0 ||
    answered < 0 ||
    answered > configured
  ) {
    return ['The peer network health is not valid.'];
  }
  if (configured === 0) {
    return ['The peer network is on but has no configured peers.'];
  }
  const failed =
    network.failed === undefined || network.failed === null
      ? configured - answered
      : Number(network.failed);
  if (!Number.isInteger(failed) || failed < 0 || failed > configured) {
    return ['The peer network health is not valid.'];
  }
  const missing = Math.max(configured - answered, failed);
  if (missing > 0) {
    const peerWord = configured === 1 ? 'peer' : 'peers';
    return [`${missing} of ${configured} configured ${peerWord} did not answer.`];
  }
  return [];
}

/**
 * Ask the status endpoint up to `attempts` times. Returns
 * { ok, body, problems }. Never throws.
 */
export async function checkPeers({
  base = DEFAULT_BASE,
  attempts = DEFAULT_ATTEMPTS,
  delayMs = DEFAULT_DELAY_MS,
  timeoutMs = 12_000,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const tries = Math.max(1, Number(attempts) || 1);
  let lastBody = null;
  let problems = ['The peer check did not run.'];
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const response = await fetchImpl(`${base}/api/status`, {
        headers: { 'user-agent': 'Cove-peer-watch/1' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body = await response.json();
      lastBody = body;
      // An older machine during a rolling deploy does not report peer health
      // yet. Do not open a false alert; the next run sees the new field.
      if (
        body &&
        typeof body === 'object' &&
        !Object.prototype.hasOwnProperty.call(body, 'peerNetwork')
      ) {
        log('ok  this server does not report peer health yet');
        return { ok: true, body, problems: [] };
      }
      problems = peerProblems(body);
      if (problems.length === 0) {
        if (body?.peerNetwork?.enabled) {
          log(
            `ok  every configured peer answered (${body.peerNetwork.answered}/${body.peerNetwork.configured})`,
          );
        } else {
          log('ok  the peer network is off (single machine)');
        }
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
  const result = await checkPeers();
  if (!result.ok) {
    console.log(`peer check failed: ${result.problems.join('; ')}`);
    process.exitCode = 1;
  }
}
