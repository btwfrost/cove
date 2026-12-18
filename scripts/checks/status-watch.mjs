// Shared retry loop for the /api/status alert checks. A caller supplies the
// problem test and the success line; this module handles fetch, retries,
// timeouts and the environment settings.

/** Read `<PREFIX>_CHECK_BASE`, `<PREFIX>_CHECK_ATTEMPTS` and delay settings. */
export function readWatchEnv(prefix, env = process.env) {
  const base = String(
    env[`${prefix}_CHECK_BASE`] || env.SITE_URL || 'https://covevoice.com',
  ).replace(/\/+$/, '');
  const attempts = Math.max(1, Number(env[`${prefix}_CHECK_ATTEMPTS`]) || 3);
  const given = env[`${prefix}_CHECK_DELAY_MS`];
  let delayMs = 5000;
  if (given !== undefined && given !== '') {
    const value = Number(given);
    if (Number.isFinite(value) && value >= 0) delayMs = value;
  }
  return { base, attempts, delayMs };
}

/**
 * Ask the status endpoint up to `attempts` times.
 * `problems(body)` returns plain sentences; `pass(body)` returns the ok line.
 * `skip(body)` may return a line to finish early (for an older server).
 * Returns { ok, body, problems }. Never throws.
 */
export async function watchStatus({
  base,
  attempts = 3,
  delayMs = 5000,
  timeoutMs = 12_000,
  fetchImpl = fetch,
  log = console.log,
  userAgent = 'Cove-status-watch/1',
  problems,
  pass,
  skip = null,
} = {}) {
  const tries = Math.max(1, Number(attempts) || 1);
  let lastBody = null;
  let lastProblems = ['The status check did not run.'];
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const response = await fetchImpl(`${base}/api/status`, {
        headers: { 'user-agent': userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body = await response.json();
      lastBody = body;
      const early = typeof skip === 'function' ? skip(body) : null;
      if (early) {
        log(early);
        return { ok: true, body, problems: [] };
      }
      lastProblems = problems(body);
      if (lastProblems.length === 0) {
        log(pass(body));
        return { ok: true, body, problems: [] };
      }
      log(`lost ${lastProblems.join('; ')} (attempt ${attempt}/${tries})`);
    } catch (error) {
      lastBody = null;
      lastProblems = [`The status endpoint did not answer: ${error.message}`];
      log(`${lastProblems[0]} (attempt ${attempt}/${tries})`);
    }
    if (attempt < tries) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return { ok: false, body: lastBody, problems: lastProblems };
}
