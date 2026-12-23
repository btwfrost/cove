/** Pure email-health rules, kept apart from the network and database. */
export const FAILURE_WINDOW_MS = 30 * 60_000;

/**
 * True when the From address is an active Brevo sender, or its domain is
 * authenticated and verified in Brevo. The lists come from GET /v3/senders
 * and GET /v3/senders/domains.
 */
export function senderIsActive(senders, from, domains = []) {
  const address = String(from ?? '').trim().toLowerCase();
  if (!address) return false;
  const domain = address.includes('@') ? address.split('@').pop() : '';
  const senderList = Array.isArray(senders) ? senders : [];
  if (
    senderList.some(
      (row) =>
        row?.active === true && String(row?.email ?? '').trim().toLowerCase() === address,
    )
  ) {
    return true;
  }
  if (!domain) return false;
  const domainList = Array.isArray(domains) ? domains : [];
  return domainList.some(
    (row) =>
      row?.authenticated === true &&
      row?.verified === true &&
      String(row?.domain_name ?? '').trim().toLowerCase() === domain,
  );
}

/**
 * `inactive` is the silent-delivery failure. `failed` is a recent send that
 * Brevo refused. An old failure stops colouring the page after 30 minutes,
 * but the time stays in `lastSend` for the operator.
 */
export function mailState({ senderActive, lastSend, now = Date.now() }) {
  const recentFailure = Boolean(
    lastSend && !lastSend.ok && now - Number(lastSend.at) < FAILURE_WINDOW_MS,
  );
  let state = 'error';
  if (senderActive === false) state = 'inactive';
  else if (recentFailure) state = 'failed';
  else if (senderActive === true) state = 'ok';
  return state;
}

export function mailHealthFallback() {
  return { state: 'error', lastSend: null, checkedAt: Date.now() };
}
