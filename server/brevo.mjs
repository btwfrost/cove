// Small Brevo transactional email client shared by the server and checks.
import { senderIsActive } from './mail-health.mjs';

export const BREVO_API = 'https://api.brevo.com/v3';

export function brevoApiKey(env = process.env) {
  return String(env.BREVO_API_KEY ?? '').trim();
}

export async function brevoRequest(apiKey, path, { method = 'GET', body, timeoutMs = 12_000 } = {}) {
  try {
    const response = await fetch(`${BREVO_API}${path}`, {
      method,
      headers: {
        'api-key': apiKey,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body: data };
  } catch (error) {
    return { ok: false, status: 0, body: null, networkError: error?.name ?? 'Error' };
  }
}

export function brevoErrorText(result) {
  const code = typeof result?.body?.code === 'string' ? result.body.code : '';
  const message =
    typeof result?.body?.message === 'string' ? result.body.message.slice(0, 200) : '';
  return [
    result?.status ? `HTTP ${result.status}` : 'network error',
    code,
    message,
  ]
    .filter(Boolean)
    .join(' ');
}

export async function sendBrevoEmail(
  apiKey,
  { from, fromName, to, subject, html, text, timeoutMs = 12_000 },
) {
  const result = await brevoRequest(apiKey, '/smtp/email', {
    method: 'POST',
    timeoutMs,
    body: {
      sender: { email: from, name: fromName },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    },
  });
  if (!result.ok) return { ok: false, error: result };
  return { ok: true, body: result.body };
}

/**
 * True or false when Brevo lists can answer. Null when the lists are missing
 * and a decision needs them, so a network error is not reported as inactive.
 */
export function senderReadyFromLists(from, senders, domains) {
  if (!Array.isArray(senders)) return null;
  const address = String(from ?? '').trim().toLowerCase();
  if (
    senders.some(
      (row) =>
        row?.active === true && String(row?.email ?? '').trim().toLowerCase() === address,
    )
  ) {
    return true;
  }
  if (!Array.isArray(domains)) return null;
  return senderIsActive(senders, from, domains);
}

export async function brevoSenderReady(apiKey, from, timeoutMs = 2500) {
  const [sendersResult, domainsResult] = await Promise.all([
    brevoRequest(apiKey, '/senders', { timeoutMs }),
    brevoRequest(apiKey, '/senders/domains', { timeoutMs }),
  ]);
  const senders =
    sendersResult.ok && Array.isArray(sendersResult.body?.senders)
      ? sendersResult.body.senders
      : null;
  const domains =
    domainsResult.ok && Array.isArray(domainsResult.body?.domains)
      ? domainsResult.body.domains
      : null;
  return senderReadyFromLists(from, senders, domains);
}
