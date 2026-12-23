// Transactional email through Brevo.
//
// Brevo needs one API key. It is read from the environment, never from the
// repo. On Fly the secret is named BREVO_API_KEY. Sending and the sender
// health check use only the Brevo API; there is no Mailjet path.
import { one, run } from './db.mjs';
import { brevoApiKey, brevoErrorText, brevoSenderReady, sendBrevoEmail } from './brevo.mjs';
import { mailState } from './mail-health.mjs';
import { PUBLIC_ORIGIN, SUPPORT_EMAIL } from './instance.mjs';

export { mailHealthFallback } from './mail-health.mjs';

const API_KEY = brevoApiKey();
const FROM = String(process.env.MAIL_FROM ?? 'no-reply@covevoice.com').trim();
const FROM_NAME = String(process.env.MAIL_FROM_NAME ?? 'Cove').trim();

export function mailConfigured() {
  return Boolean(API_KEY && FROM);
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
  return brevoSenderReady(API_KEY, FROM, SENDER_TIMEOUT_MS);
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
 * Checks the Brevo sender before trusting a successful HTTP answer. A
 * deactivated sender or an unverified sender domain can stop delivery without
 * an error at send time, which is how a sign-up code can disappear.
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
      ? 'Cove email ALERT: the Brevo sender is inactive. Sign-up codes are not delivered.'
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
  try {
    const result = await sendBrevoEmail(API_KEY, {
      from: FROM,
      fromName: FROM_NAME,
      to,
      subject,
      html,
      text,
    });
    if (!result.ok) {
      console.error('[mail] Brevo said', brevoErrorText(result.error));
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
