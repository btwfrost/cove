// Transactional email through Mailjet.
//
// Mailjet needs two values: an API key (the username) and a secret key (the
// password). Both are read from the environment, never from the repo.
// The Fly secrets are named MAIL_API_KEY and MAIL_SECRET_API. The Mailjet
// names still work for a self-hosted copy.
const API_KEY = String(process.env.MAILJET_API_KEY ?? process.env.MAIL_API_KEY ?? '').trim();
const SECRET_KEY = String(process.env.MAILJET_SECRET_KEY ?? process.env.MAIL_SECRET_API ?? '').trim();
const FROM = String(process.env.MAIL_FROM ?? 'no-reply@covevoice.com').trim();
const FROM_NAME = String(process.env.MAIL_FROM_NAME ?? 'Cove').trim();

export function mailConfigured() {
  return Boolean(API_KEY && SECRET_KEY && FROM);
}

/** Sends one plain and HTML email. Returns { ok, error } and never throws. */
export async function sendMail({ to, subject, text, html }) {
  if (!mailConfigured()) return { ok: false, error: 'Email is not set up.' };
  const auth = Buffer.from(`${API_KEY}:${SECRET_KEY}`).toString('base64');
  try {
    const response = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/json',
      },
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
      return { ok: false, error: 'The mail service did not accept the message.' };
    }
    return { ok: true };
  } catch (error) {
    console.error('[mail]', error);
    return { ok: false, error: 'The mail service did not answer.' };
  }
}

export function verificationEmail(code) {
  const text = [
    `Your Cove code is ${code}.`,
    '',
    'It expires in 10 minutes. If you did not ask for this, ignore this email.',
    '',
    'Cove',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#080b11;color:#e8eef7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:32px">
    <div style="max-width:420px;margin:0 auto;background:#0b0f16;border:1px solid #1a2230;border-radius:16px;padding:28px">
      <p style="margin:0 0 18px;font-size:13px;letter-spacing:.18em;color:#7ff0d4">COVE</p>
      <h1 style="margin:0 0 10px;font-size:22px">Your sign-in code</h1>
      <p style="margin:0 0 20px;color:#a3b2c7;font-size:14px">Type this code to finish making your account.</p>
      <p style="margin:0 0 20px;font-size:34px;font-weight:700;letter-spacing:.28em;color:#ffffff">${code}</p>
      <p style="margin:0;color:#6b7a90;font-size:12px">It expires in 10 minutes. If you did not ask for this, ignore this email.</p>
    </div>
  </body></html>`;
  return { text, html };
}
