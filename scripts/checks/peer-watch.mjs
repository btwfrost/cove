// Checks that every peer configured in COVE_PEERS answers the health probe.
//
// A stale peer address (for example an old Fly machine after a replacement)
// still leaves every listed region up, so the region check cannot see it. The
// status page counts configured and answering peers; this check fails when a
// configured peer does not answer. It asks /api/status, retries a miss twice
// because the status answer is cached for five seconds, and exits non-zero
// when a peer is still missing. The Peer alert workflow runs it every ten
// minutes and opens a GitHub issue, like the region alert. Run it by hand with:
//
//   npm run check:peers
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWatchEnv, watchStatus } from './status-watch.mjs';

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
export async function checkPeers(options = {}) {
  const env = readWatchEnv('PEER');
  return watchStatus({
    base: options.base ?? env.base,
    attempts: options.attempts ?? env.attempts,
    delayMs: options.delayMs ?? env.delayMs,
    timeoutMs: options.timeoutMs ?? 12_000,
    fetchImpl: options.fetchImpl ?? fetch,
    log: options.log ?? console.log,
    userAgent: 'Cove-peer-watch/1',
    problems: peerProblems,
    // An older machine during a rolling deploy does not report peer health
    // yet. Do not open a false alert; the next run sees the new field.
    skip: (body) =>
      body &&
      typeof body === 'object' &&
      !Object.prototype.hasOwnProperty.call(body, 'peerNetwork')
        ? 'ok  this server does not report peer health yet'
        : null,
    pass: (body) =>
      body?.peerNetwork?.enabled
        ? `ok  every configured peer answered (${body.peerNetwork.answered}/${body.peerNetwork.configured})`
        : 'ok  the peer network is off (single machine)',
  });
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
