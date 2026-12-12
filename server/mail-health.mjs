/** Pure email-health rules, kept apart from the network and database. */
export const FAILURE_WINDOW_MS = 30 * 60_000;

/** True when the From address, or its whole domain, is an Active sender. */
export function senderIsActive(rows, from) {
  const address = String(from ?? '').trim().toLowerCase();
  if (!address) return false;
  const domain = address.split('@')[1] ?? '';
  return (Array.isArray(rows) ? rows : []).some((row) => {
    const email = String(row?.Email ?? '').toLowerCase();
    return (
      row?.Status === 'Active' &&
      (email === address || (domain && email === `*@${domain}`))
    );
  });
}

/**
 * `inactive` is the silent-delivery failure. `failed` is a recent send that
 * Mailjet refused. An old failure stops colouring the page after 30 minutes,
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
