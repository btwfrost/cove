// Transactional email through Mailjet.
//
// Mailjet needs two values: an API key (the username) and a secret key (the
// password). Both are read from the environment, never from the repo.
// The Fly secrets are named MAIL_API_KEY and MAIL_SECRET_API. The Mailjet
// names still work for a self-hosted copy.
import { one, run } from './db.mjs';
import { mailState, senderIsActive } from './mail-health.mjs';
import { PUBLIC_ORIGIN, SUPPORT_EMAIL } from './instance.mjs';

export { mailHealthFallback } from './mail-health.mjs';

const API_KEY = String(process.env.MAILJET_API_KEY ?? process.env.MAIL_API_KEY ?? '').trim();
const SECRET_KEY = String(process.env.MAILJET_SECRET_KEY ?? process.env.MAIL_SECRET_API ?? '').trim();
const FROM = String(process.env.MAIL_FROM ?? 'no-reply@covevoice.com').trim();
const FROM_NAME = String(process.env.MAIL_FROM_NAME ?? 'Cove').trim();

export function mailConfigured() {
  return Boolean(API_KEY && SECRET_KEY && FROM);
}

/** The last send, cached here and shared through the database. */
let lastSend = null;
let senderCache = null;
let senderCheck = null;
const SENDER_CACHE_MS = 5 * 60_000;
const SENDER_RETRY_MS = 60_000;
const SENDER_TIMEOUT_MS = 2500;


async function recordSend(ok, error) {
  const at = Date.now();
  lastSend = { ok, at, ...(ok ? {} : { error: error || 'Send failed.' }) };
  if (ok) alertedState = 'ok';
  else void alertOnFailure('failed', lastSend);
  try {
    await run(
      `INSERT INTO mail_health (id, last_ok, last_at, last_error)
       VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE
       SET last_ok = EXCLUDED.last_ok,
           last_at = EXCLUDED.last_at,
           last_error = EXCLUDED.last_error`,
      [ok, at, ok ? null : error || 'Send failed.'],
    );
  } catch (error) {
    // Email must still work when the health row cannot be written.
    console.error('[mail] health record:', error.message);
  }
}

async function sharedLastSend() {
  try {
    const row = await one('SELECT last_ok, last_at, last_error FROM mail_health WHERE id = 1');
    if (!row) return null;
    return {
      ok: Boolean(row.last_ok),
      at: Number(row.last_at),
      ...(row.last_error ? { error: row.last_error } : {}),
    };
  } catch {
    return null;
  }
}

async function checkSender() {
  const auth = Buffer.from(`${API_KEY}:${SECRET_KEY}`).toString('base64');
  try {
    const response = await fetch('https://api.mailjet.com/v3/REST/sender?Limit=100', {
      headers: { authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(SENDER_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    const rows = Array.isArray(body?.Data) ? body.Data : [];
    return senderIsActive(rows, FROM);
  } catch {
    return null;
  }
}

async function senderActive() {
  if (
    senderCache &&
    Date.now() - senderCache.at < (senderCache.active === null ? SENDER_RETRY_MS : SENDER_CACHE_MS)
  ) {
    return senderCache;
  }
  if (!senderCheck) {
    senderCheck = checkSender()
      .then((active) => {
        senderCache = { at: Date.now(), active };
      })
      .finally(() => {
        senderCheck = null;
      });
  }
  await senderCheck;
  return senderCache ?? { at: Date.now(), active: null };
}

/**
 * Checks the Mailjet sender before trusting a successful HTTP answer. Mailjet
 * accepts a message from an inactive sender, then drops it, which is exactly
 * how a sign-up code can disappear without an error.
 */
export async function mailHealth(options = {}) {
  if (!mailConfigured()) {
    return { state: 'off', lastSend: lastSend ?? null, checkedAt: Date.now() };
  }
  // The public status page may not touch the database. The sender check is a
  // network call, but the last-send row lives in Postgres; use this machine's
  // memory in that case.
  const [shared, cache] = await Promise.all([
    options.skipShared ? Promise.resolve(null) : sharedLastSend(),
    senderActive(),
  ]);
  const last = shared ?? lastSend;
  const state = mailState({ senderActive: cache.active, lastSend: last });
  void alertOnFailure(state, last);
  return { state, lastSend: last ?? null, checkedAt: cache.at };
}

// One message per failed state on this machine. The log is always written; a
// webhook is used only when the operator sets MAIL_ALERT_WEBHOOK.
let alertedState = 'ok';
async function alertOnFailure(state, last) {
  if (state !== 'inactive' && state !== 'failed') {
    alertedState = state;
    return;
  }
  if (alertedState === state) return;
  alertedState = state;
  const text =
    state === 'inactive'
      ? 'Cove email ALERT: the Mailjet sender is inactive. Sign-up codes are not delivered.'
      : `Cove email ALERT: the last send failed (${last?.error || 'unknown error'}).`;
  console.error(`[mail] ${text}`);
  const hook = String(process.env.MAIL_ALERT_WEBHOOK ?? '').trim();
  if (!hook) return;
  try {
    await fetch(hook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, content: text, state, at: Date.now() }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (error) {
    console.error('[mail] alert webhook failed:', error.message);
  }
}

/** Sends one plain and HTML email. Returns { ok, error } and never throws. */
export async function sendMail({ to, subject, text, html }) {
  if (!mailConfigured()) {
    return { ok: false, error: 'Email is not set up.' };
  }
  const auth = Buffer.from(`${API_KEY}:${SECRET_KEY}`).toString('base64');
  try {
    const response = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({
        Messages: [
          {
            From: { Email: FROM, Name: FROM_NAME },
            To: [{ Email: to }],
            Subject: subject,
            TextPart: text,
            HTMLPart: html,
          },
        ],
      }),
    });
    const body = await response.json().catch(() => null);
    // Mailjet answers 200 even when a single message fails, so read the
    // per-message status instead of trusting the HTTP code alone.
    const status = body?.Messages?.[0]?.Status;
    if (!response.ok || (status && status !== 'success')) {
      console.error('[mail] Mailjet said', response.status, JSON.stringify(body).slice(0, 300));
      await recordSend(false, 'The mail service did not accept the message.');
      return { ok: false, error: 'The mail service did not accept the message.' };
    }
    await recordSend(true);
    return { ok: true };
  } catch (error) {
    console.error('[mail]', error);
    await recordSend(false, 'The mail service did not answer.');
    return { ok: false, error: 'The mail service did not answer.' };
  }
}

function localizeEmail(mail) {
  const replace = (value) =>
    value
      .replaceAll('https://covevoice.com', PUBLIC_ORIGIN)
      .replaceAll('support@covevoice.com', SUPPORT_EMAIL);
  return { text: replace(mail.text), html: replace(mail.html) };
}

export function passwordResetEmail(code) {
  const text = [
    `Your Cove password reset code is ${code}.`,
    '',
    'It expires in 15 minutes. If you did not ask for this, ignore this email; your password stays the same.',
    '',
    'This is a service message about your Cove account.',
    'Privacy: https://covevoice.com/privacy',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Reset your password</h1>
      <p style="margin:0 0 20px;color:#b5bac1;font-size:14px">Type this code in Cove, then choose a new password.</p>
      <p style="margin:0 0 20px;font-size:34px;font-weight:700;letter-spacing:.28em;color:#ffffff">${code}</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">It expires in 15 minutes. If you did not ask for this, ignore this email; your password stays the same.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>`;
  return localizeEmail({ text, html });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function emailChangedEmail(oldEmail, newEmail) {
  const safeOld = escapeHtml(oldEmail);
  const safeNew = escapeHtml(newEmail);
  const text = [
    `The email on your Cove account was changed from ${oldEmail} to ${newEmail}.`,
    '',
    'If you did this, nothing else is needed. If you did not, reset your password at once and contact support@covevoice.com.',
    '',
    'This is a service message about your Cove account.',
    'Privacy: https://covevoice.com/privacy',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your email changed</h1>
      <p style="margin:0 0 14px;color:#b5bac1;font-size:14px">The address on your account was changed from <strong>${safeOld}</strong> to <strong>${safeNew}</strong>.</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">If you did not do this, reset your password at once and contact support@covevoice.com.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>`;
  return localizeEmail({ text, html });
}

export function passwordChangedEmail() {
  const text = [
    'Your Cove password was changed, and every old session was signed out.',
    '',
    'If you did this, you can sign in with the new password. If you did not, reset it again and contact support@covevoice.com at once.',
    '',
    'This is a service message about your Cove account.',
    'Privacy: https://covevoice.com/privacy',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your password changed</h1>
      <p style="margin:0 0 14px;color:#b5bac1;font-size:14px">Every old session was signed out. You can sign in with the new password.</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">If you did not do this, reset your password again and contact support@covevoice.com at once.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>`;
  return localizeEmail({ text, html });
}

export function verificationEmail(code) {
  const text = [
    `Your Cove code is ${code}.`,
    '',
    'It expires in 10 minutes. If you did not ask for this, ignore this email.',
    '',
    'This is a service message about your Cove account.',
    'Privacy: https://covevoice.com/privacy',
    'Cove',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#1e1f22;border:1px solid #2b2d31;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#5865f2">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your sign-in code</h1>
      <p style="margin:0 0 20px;color:#b5bac1;font-size:14px">Type this code to finish making your account.</p>
      <p style="margin:0 0 20px;font-size:34px;font-weight:700;letter-spacing:.28em;color:#ffffff">${code}</p>
      <p style="margin:0 0 14px;color:#80848e;font-size:12px">It expires in 10 minutes. If you did not ask for this, ignore this email.</p>
      <p style="margin:0;color:#80848e;font-size:12px">This is a service message about your Cove account. <a href="https://covevoice.com/privacy" style="color:#5865f2">Privacy</a></p>
    </div>
  </body></html>`;
  return localizeEmail({ text, html });
}
